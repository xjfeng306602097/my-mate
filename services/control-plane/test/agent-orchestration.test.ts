import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { AgentDagRunner, dependencyResultBundle, limitDependencyResultBundle, MAX_DEPENDENCY_RESULT_BUNDLE_BYTES, semanticResultFailure, workerDependencyBundleValidationError } from "../src/agent-dag-runner.js";
import { addAgentDagTask, cancelAgentDag, createAgentDag, ensureDefaultExecutionPolicy, getAgentDag, getAgentTask, listAgentDagGates, listAgentDags, listAgentMessages, listAgentResults, listAgentTeams, pauseAgentDag, planAggregationFailureRecovery, recoverInterruptedAgentDags, repairAggregationFailureDags, resolveAgentDagGate, resumeAgentDag, retryAgentDag, saveAgentDag, saveAgentResult, saveAgentTask, upsertAgentTeam } from "../src/agent-orchestration-store.js";
import { createAgentBindingSnapshot, createAgentRun, listAgentRuns, recoverOrphanedAgentRuns, saveAgentRun, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSessionMessage, listSessionMessages } from "../src/session-message-store.js";
import { createSession, getSession, saveSession } from "../src/session-store.js";
import { buildPublishedTemplate, getJson, postJson, resetTestRoot, seedAgentProfile, seedTemplate, startTestServer, TEST_ROOT } from "./helpers.js";
import { configureAgentDagExecutionHandler, configureSubagentProvider, executeConversationTool, getConversationToolDefinitions } from "../src/conversation-tools.js";
import { AgentDagSubagentProvider } from "../src/subagent-provider.js";
import { getDagProposal, listSessionDagProposals, saveDagProposal, updateDagProposal } from "../src/dag-proposal-store.js";
import { compileDagProposalToAgentDag, dagDefinitionFromPlannerDraft, dagDefinitionFromWorkflowTemplate, evaluateExplicitDagIntentConformance, normalizeDagDefinition } from "../src/orchestration-protocol.js";
import { listRuns } from "../src/run-store.js";
import { acquireAgentDagLease, getAgentDagLease, releaseAgentDagLease, requestAgentDagCancellation } from "../src/agent-dag-lease-store.js";
import { applyConversationWorkspaceOperations, finalizeConversationCodingTransaction, getConversationCodingTransaction, searchConversationWorkspace } from "../src/conversation-coding-workspace.js";
import { registerWorkspaceBinding } from "../src/workspace-binding-store.js";
import { completeConversationAction, createConversationAction } from "../src/conversation-action-store.js";
import { listAgentRunEvents } from "../src/agent-run-event-store.js";
import { createSessionAttachment } from "../src/session-attachment-store.js";
import { AGENT_DAG_LEASES_DIR, AGENT_TASKS_DIR, AGENT_VERSIONS_DIR } from "../src/config.js";
import { openRelationalDatabase } from "../src/db/sqlite-database.js";
import { getNodeExecutionEvidenceView } from "../src/agent-dag-evidence-view.js";
import { listAgentDagEvents } from "../src/agent-dag-event-store.js";
import { beginTaskCheckpoint, getLatestTaskCheckpoint, getTaskCheckpoint, listTaskCheckpoints, transitionTaskCheckpoint, updateTaskCheckpointLongTaskRuntime } from "../src/task-checkpoint-store.js";
import { getTaskExecutionRoutePreference } from "../src/task-execution-route.js";
import { aggregationNodeResultsForPrompt, summaryContradictsAcceptedReviewer } from "../src/agent-dag-aggregation.js";
import { readAgentDependencyResultPage } from "../src/agent-dependency-result-reader.js";
import { dependencyResultDigest, dependencyResultFieldDigest } from "../src/dependency-result-content.js";
import { resolveAgentCapabilities } from "../src/agent-capability-resolver.js";
import { getCapabilityPluginHost } from "../src/plugin-host.js";
import { runWithSystemWorkspaceContext } from "../src/request-security.js";

test("Main Agent aggregation detects explicit missing Reviewer claims", () => {
  assert.equal(summaryContradictsAcceptedReviewer("No reviewer was recorded."), true);
  assert.equal(summaryContradictsAcceptedReviewer("without an independent reviewer"), true);
  assert.equal(summaryContradictsAcceptedReviewer("review_verdict: null"), true);
  assert.equal(summaryContradictsAcceptedReviewer("没有记录独立的审核员。"), true);
});

test("Main Agent aggregation ignores unrelated negative facts near an accepted Reviewer", () => {
  assert.equal(
    summaryContradictsAcceptedReviewer("No external dependencies; verified and reviewer-accepted."),
    false,
  );
});

test("explicit Chinese unmet-result language prevents a node from being marked complete", () => {
  assert.equal(semanticResultFailure({ text: "本轮不达标，本任务不应被标记为已完成。" }, "本轮不达标，本任务不应被标记为已完成。")?.status, "blocked");
  assert.equal(semanticResultFailure({ text: "本交付不应被视为数据结论已完成，证据不足。" }, "本交付不应被视为数据结论已完成，证据不足。")?.status, "blocked");
  assert.equal(semanticResultFailure({ text: "已完成，数据有官方来源。" }, "已完成，数据有官方来源。"), null);
});

test("aggregation prompt preserves every node and excludes bulky execution evidence", () => {
  const projected = aggregationNodeResultsForPrompt([
    { node_id: "node:a", name: "A", summary: "A result", output: { session_id: "session:a", text: "A", evidence: { huge: "x".repeat(100_000) } }, verification: { status: "verified", evidence: { huge: "x".repeat(100_000) } } },
    { node_id: "node:b", name: "B", summary: "B result", output: { session_id: "session:b", text: "B" }, verification: { status: "rejected" } },
  ]);
  assert.deepEqual(projected.map((item) => item.name), ["A", "B"]);
  assert.equal(JSON.stringify(projected).includes("x".repeat(1_000)), false);
  assert.equal(JSON.stringify(projected).includes("A result"), true);
  assert.equal(JSON.stringify(projected).includes("B result"), true);
});

test("dependency result input is byte bounded while retaining handoff identity and artifacts", () => {
  const artifact = { artifact_id: "artifact:design", kind: "workspace_file", name: "DESIGN.md", uri: `workspace:///${"quoted\\path/".repeat(2_000)}`, mime_type: "text/markdown", sha256: "a".repeat(64), size_bytes: 42, producer_agent_run_id: "run:worker", metadata: { report: "x".repeat(10_000) } };
  const bundle = {
    schema_version: 1 as const,
    dag_id: "dag:large-input",
    state_revision: 7,
    generated_at: "2026-09-12T00:00:00.000Z",
    dependencies: Array.from({ length: 6 }, (_, index) => ({
      node_id: `node:worker:${index}`,
      node_name: "Worker",
      node_status: "completed" as const,
      result: {
        schema_version: 1 as const,
        producer_node_id: `node:worker:${index}`,
        producer_task_id: `task:worker:${index}`,
        producer_result_id: `result:worker:${index}`,
        result_id: `result:worker:${index}`,
        status: "completed" as const,
        summary: "s\\n\"".repeat(50_000),
        typed_output: { report: "x\\n\"".repeat(50_000) },
        artifact_refs: [artifact],
        evidence_refs: Array.from({ length: 100 }, () => `evidence:${"\\\"".repeat(2_000)}`),
        generated_at: "2026-09-12T00:00:00.000Z",
      },
    })),
  };
  const limited = limitDependencyResultBundle(bundle);
  assert.ok(Buffer.byteLength(JSON.stringify(limited), "utf8") <= MAX_DEPENDENCY_RESULT_BUNDLE_BYTES);
  const dependency = limited.dependencies[0]!;
  assert.equal(limited.dependencies.length, 6);
  assert.equal(dependency.node_id, "node:worker:0");
  assert.equal(dependency.node_status, "completed");
  assert.equal(dependency.result?.result_id, "result:worker:0");
  assert.equal(dependency.result?.status, "completed");
  const artifactRef = dependency.result?.artifact_refs[0]!;
  assert.equal(artifactRef.artifact_id, artifact.artifact_id);
  assert.equal(artifactRef.name, artifact.name);
  assert.equal(artifactRef.sha256, artifact.sha256);
  assert.equal(artifactRef.metadata.truncated, true);
  assert.equal((dependency.result as Record<string, unknown>).evidence_refs_truncated, true);
  const summary = dependency.result?.summary as unknown as { truncated?: boolean; original_bytes?: number };
  assert.equal(summary.truncated, true);
  assert.ok((summary.original_bytes || 0) > 100_000);
  const output = dependency.result?.typed_output as { value?: string; truncated?: boolean; original_bytes?: number };
  assert.equal(output.truncated, true);
  assert.ok((output.original_bytes || 0) > 100_000);
});

test("dependency result input reports an explicit budget error when an artifact identity cannot fit", () => {
  const bundle = {
    schema_version: 1 as const,
    dag_id: "dag:identity-overflow",
    state_revision: 1,
    generated_at: "2026-09-12T00:00:00.000Z",
    dependencies: [{
      node_id: "node:worker",
      node_name: "Worker",
      node_status: "completed" as const,
      result: {
        schema_version: 1 as const,
        producer_node_id: "node:worker",
        producer_task_id: "task:worker",
        producer_result_id: "result:worker",
        result_id: "result:worker",
        status: "completed" as const,
        summary: "done",
        typed_output: {},
        artifact_refs: [{ artifact_id: "artifact:".concat("x".repeat(MAX_DEPENDENCY_RESULT_BUNDLE_BYTES)), kind: "workspace_file", name: "output.txt", uri: null, mime_type: null, sha256: null, size_bytes: 1, producer_agent_run_id: null, metadata: {} }],
        evidence_refs: [],
        generated_at: "2026-09-12T00:00:00.000Z",
      },
    }],
  };
  assert.throws(() => limitDependencyResultBundle(bundle), (error: unknown) => (error as { code?: string }).code === "input_budget_exceeded");
});

test("Worker dependency input rejects compacted page references but accepts complete pinned fields", () => {
  const base = {
    schema_version: 1 as const,
    dag_id: "dag:worker-reader",
    state_revision: 1,
    generated_at: "2026-09-18T00:00:00.000Z",
    dependencies: [{
      node_id: "node:source",
      node_name: "Source",
      node_status: "completed" as const,
      result: {
        schema_version: 1 as const,
        producer_node_id: "node:source",
        producer_task_id: "task:source",
        producer_result_id: "result:source",
        result_id: "result:source",
        agent_run_id: "run:source",
        status: "completed" as const,
        result_digest: "result-digest",
        content_digest: dependencyResultFieldDigest({ summary: "complete upstream result", typed_output: { accepted: true } }),
        summary: "complete upstream result",
        typed_output: { accepted: true },
        artifact_refs: [],
        evidence_refs: [],
        state_revision: null,
        generated_at: "2026-09-18T00:00:00.000Z",
      },
      result_binding: { result_id: "result:source", state_revision: null, generated_at: "2026-09-18T00:00:00.000Z", producer_node_id: "node:source", producer_task_id: "task:source", result_digest: "result-digest", agent_run_id: "run:source" },
    }],
  };
  assert.equal(workerDependencyBundleValidationError(base), null);
  const compacted = structuredClone(base);
  compacted.dependencies[0]!.result!.summary = {
    truncated: true,
    content_ref: "agent-dependency-result:result%3Asource/summary?digest=sha256",
  } as never;
  assert.equal(workerDependencyBundleValidationError(compacted), "unresolved_page_reference");
  const missingResult = structuredClone(base);
  missingResult.dependencies[0]!.result = null as never;
  assert.equal(workerDependencyBundleValidationError(missingResult), "malformed_dependency");
  const staleRunBinding = structuredClone(base);
  staleRunBinding.dependencies[0]!.result_binding!.agent_run_id = "run:other";
  assert.equal(workerDependencyBundleValidationError(staleRunBinding), "binding_mismatch");
  const compactedEvidence = structuredClone(base);
  (compactedEvidence.dependencies[0]!.result! as Record<string, unknown>).evidence_refs_truncated = true;
  assert.equal(workerDependencyBundleValidationError(compactedEvidence), "unresolved_compacted_reference");
});

function configureAgents(web = false) {
  if (web) getCapabilityPluginHost().discover();
  const webTools = web ? ["web_search", "web_fetch"] : [];
  const connection = upsertProviderConnection({ connection_id: "orchestration-provider", name: "Orchestration Provider", agent_runtime: "glm", provider: "glm", protocol: "openai-compatible", base_url: "https://provider.example", models: ["orchestration-model", "unique-research-model", "shared-research-model"], default_model: "orchestration-model", api_key: "orchestration-secret", credential_source: "managed", credential_env: "GLM_API_KEY", status: "active", metadata: {} });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "deterministic test fixture", duration_ms: 1, model: "orchestration-model" });
  seedAgentProfile({ profile_id: "default-agent", name: "Main Agent", description: "Main", provider_connection_id: connection.connection_id, agent_runtime: "glm", default_skills: [], allowed_tools: ["workspace_read_text", "workspace_search", "dag_status", "delegate_task", ...webTools], policy_tags: ["autopilot"], status: "active", metadata: {} });
  upsertAgentDefinition({ agentId: "worker-agent", name: "Worker Agent", createdBy: "test", version: { role: "worker", model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "orchestration-model", allow_runtime_override: false }, tool_policy: { allowed_tools: ["workspace_read_text", "workspace_search", ...webTools], denied_tools: [], max_tool_rounds: 8 }, workspace_policy: { read: true, write: false, allowed_project_ids: [] } } });
  upsertAgentDefinition({ agentId: "reviewer-agent", name: "Reviewer Agent", createdBy: "test", version: { role: "reviewer", model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "orchestration-model", allow_runtime_override: false }, tool_policy: { allowed_tools: ["workspace_read_text"], denied_tools: [], max_tool_rounds: 4 }, workspace_policy: { read: true, write: false, allowed_project_ids: [] } } });
}

function authorizeDagSession(session: ReturnType<typeof createSession>, goal = "Create a DAG Workflow for this test.") {
  session.current_goal = goal;
  saveSession(session);
  return session;
}

test("startup recovery closes stale non-DAG AgentRuns without touching workflow runs", () => {
  resetTestRoot();
  configureAgents();
  const binding = createAgentBindingSnapshot({ agentId: "default-agent" });
  const orphan = createAgentRun({ workspaceId: "default", kind: "conversation", bindingSnapshot: binding, sessionId: "orphan-session" });
  orphan.started_at = new Date(Date.now() - 31 * 60_000).toISOString();
  orphan.created_at = orphan.started_at;
  saveAgentRun(orphan);
  const workflow = createAgentRun({ workspaceId: "default", kind: "workflow_node", bindingSnapshot: binding, workflowRunId: "dag-live", nodeRunId: "node-live" });
  workflow.started_at = orphan.started_at;
  workflow.created_at = orphan.started_at;
  saveAgentRun(workflow);
  const recovered = recoverOrphanedAgentRuns("default");
  assert.deepEqual(recovered.map((run) => run.agent_run_id), [orphan.agent_run_id]);
  assert.equal(listAgentRuns("default").find((run) => run.agent_run_id === orphan.agent_run_id)?.status, "failed");
  assert.equal(listAgentRuns("default").find((run) => run.agent_run_id === orphan.agent_run_id)?.error_code, "agent_run_orphaned");
  assert.equal(listAgentRuns("default").find((run) => run.agent_run_id === workflow.agent_run_id)?.status, "running");
});

test("Agent Team and DAG enforce role, depth, budget, and permission inheritance", () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const team = upsertAgentTeam({ workspaceId: "default", name: "Delivery Team", orchestratorMemberId: "main", reviewerMemberIds: ["review"], members: [{ member_id: "main", agent_id: "default-agent", agent_version: 1, role: "orchestrator", capability_tags: ["planning"], required: true }, { member_id: "worker", agent_id: "worker-agent", agent_version: 1, role: "worker", capability_tags: ["execution"], required: true }, { member_id: "review", agent_id: "reviewer-agent", agent_version: 1, role: "reviewer", capability_tags: ["quality"], required: true }], policy: { max_concurrency: 2, max_delegation_depth: 2, require_reviewer: true } });
  const dag = createAgentDag({ workspaceId: "default", sessionId: "session-team", idempotencyKey: "team-dag", teamId: team.team_id, title: "Team DAG", objective: "Deliver verified work", orchestratorBinding: main, createdBy: "test" });
  const added = addAgentDagTask({ dag, name: "Read project", objective: "Inspect project", binding: worker, allowedTools: ["workspace_read_text", "workspace_apply_operations"], requestedAutonomy: "autopilot", idempotencyKey: "read-project" });
  assert.deepEqual(added.task.permission_ceiling.allowed_tools, ["workspace_read_text"]);
  assert.equal(added.task.permission_ceiling.workspace_write, false);
  assert.equal(added.task.depth, 1);
  assert.equal(listAgentMessages("default", dag.dag_id)[0]?.message_type, "task.request");
});

test("Agent DAG persistence rejects a corrupted AgentTask cross-reference", () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const dag = createAgentDag({ workspaceId: "default", sessionId: "cross-reference", idempotencyKey: "cross-reference", title: "Cross-reference", objective: "Reject corruption", orchestratorBinding: main, createdBy: "test" });
  const added = addAgentDagTask({ dag, name: "Worker", objective: "Produce output", binding: worker, idempotencyKey: "cross-reference-worker" });
  fs.rmSync(path.join(AGENT_TASKS_DIR, "default", `${added.task.task_id}.json`), { force: true });
  assert.throws(
    () => saveAgentDag(dag),
    (error: unknown) => (error as { code?: string }).code === "agent_dag_task_reference_mismatch",
  );
});

test("Agent DAG persistence rejects cycles expressed through dependencies and explicit edges", () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const dag = createAgentDag({ workspaceId: "default", sessionId: "cycle", idempotencyKey: "cycle", title: "Cycle", objective: "Reject cycles", orchestratorBinding: main, createdBy: "test" });
  const first = addAgentDagTask({ dag, name: "First", objective: "First", binding: worker, idempotencyKey: "cycle-first" });
  const second = addAgentDagTask({ dag, name: "Second", objective: "Second", binding: worker, dependsOn: [first.node.node_id], idempotencyKey: "cycle-second" });
  first.node.depends_on = [second.node.node_id];
  assert.throws(() => saveAgentDag(dag), (error: unknown) => (error as { code?: string }).code === "agent_dag_cycle");

  first.node.depends_on = [];
  dag.edges = [
    { edge_id: "edge-first-second", from_node_id: first.node.node_id, from_port: "success", to_node_id: second.node.node_id, to_port: "input", condition: null, label: null, priority: 0, metadata: {} },
    { edge_id: "edge-second-first", from_node_id: second.node.node_id, from_port: "success", to_node_id: first.node.node_id, to_port: "input", condition: null, label: null, priority: 0, metadata: {} },
  ];
  assert.throws(() => saveAgentDag(dag), (error: unknown) => (error as { code?: string }).code === "agent_dag_cycle");
});

test("Agent DAG narrows Workspace write permission to the node tool allowlist", () => {
  resetTestRoot();
  configureAgents();
  upsertAgentDefinition({
    agentId: "write-capable-agent",
    name: "Write Capable Agent",
    createdBy: "test",
    version: {
      role: "specialist",
      model_policy: { deployment_id: null, provider_connection_id: "orchestration-provider", model: "orchestration-model", allow_runtime_override: false },
      tool_policy: { allowed_tools: ["workspace_read_text", "workspace_apply_operations"], denied_tools: [], max_tool_rounds: 8 },
      workspace_policy: { read: true, write: true, allowed_project_ids: [] },
    },
  });
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  main.tool_policy.allowed_tools = [...new Set([...main.tool_policy.allowed_tools, "workspace_apply_operations"])];
  main.workspace_policy.write = true;
  const binding = createAgentBindingSnapshot({ agentId: "write-capable-agent" });
  const dag = createAgentDag({ workspaceId: "default", sessionId: "permission-narrowing", idempotencyKey: "permission-narrowing", title: "Permission narrowing", objective: "Verify least privilege", orchestratorBinding: main, createdBy: "test" });
  const inherited = addAgentDagTask({ dag, name: "Inherited", objective: "Use the Agent defaults", binding, idempotencyKey: "inherited" });
  const noTools = addAgentDagTask({ dag, name: "No tools", objective: "Reason without tools", binding, allowedTools: [], idempotencyKey: "no-tools" });
  const readOnly = addAgentDagTask({ dag, name: "Read only", objective: "Inspect evidence", binding, allowedTools: ["workspace_read_text"], idempotencyKey: "read-only" });
  const writer = addAgentDagTask({ dag, name: "Writer", objective: "Prepare a change", binding, allowedTools: ["workspace_apply_operations"], idempotencyKey: "writer" });
  assert.deepEqual(inherited.task.permission_ceiling.allowed_tools, ["workspace_read_text", "workspace_apply_operations"]);
  assert.equal(inherited.task.permission_ceiling.workspace_write, true);
  assert.deepEqual(noTools.task.permission_ceiling.allowed_tools, []);
  assert.equal(noTools.task.permission_ceiling.workspace_write, false);
  assert.equal(readOnly.task.permission_ceiling.workspace_write, false);
  assert.equal(writer.task.permission_ceiling.workspace_write, true);
});

test("default execution policy is created once and never replaces a user policy", () => {
  resetTestRoot();
  configureAgents();
  const created = ensureDefaultExecutionPolicy("default", { isVersionReady: () => true });
  assert.equal(created?.team_id, "default-execution-policy");
  assert.equal(created?.policy.max_concurrency, 3);
  assert.equal(created?.policy.max_delegation_depth, 2);
  assert.equal(ensureDefaultExecutionPolicy("default", { isVersionReady: () => false })?.team_id, created?.team_id);
  assert.equal(listAgentTeams("default").length, 1);

  resetTestRoot();
  configureAgents();
  const custom = upsertAgentTeam({
    workspaceId: "default",
    teamId: "user-policy",
    name: "User policy",
    orchestratorMemberId: "main",
    members: [
      { member_id: "main", agent_id: "default-agent", agent_version: 1, role: "orchestrator", capability_tags: [], required: true },
      { member_id: "worker", agent_id: "worker-agent", agent_version: 1, role: "worker", capability_tags: [], required: true },
    ],
    policy: { max_concurrency: 1, max_delegation_depth: 1 },
  });
  assert.equal(ensureDefaultExecutionPolicy("default", { isVersionReady: () => true }), null);
  assert.deepEqual(listAgentTeams("default").map((item) => item.team_id), [custom.team_id]);
});

test("Agent DAG Runner executes isolated worker and reviewer sessions with protocol results", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const reviewer = createAgentBindingSnapshot({ agentId: "reviewer-agent" });
  const mainSession = createSession({ title: "Main Task", provider_connection_id: main.provider_connection_id, model: main.model });
  createAgentRun({ workspaceId: "default", kind: "conversation", bindingSnapshot: main, sessionId: mainSession.session_id });
  const dag = createAgentDag({ workspaceId: "default", sessionId: mainSession.session_id, idempotencyKey: "runner-dag", title: "Runner DAG", objective: "Execute and review", orchestratorBinding: main, policy: { require_reviewer: true, max_delegation_depth: 2 }, createdBy: "test" });
  const work = addAgentDagTask({ dag, name: "Worker", objective: "Produce evidence", binding: worker, idempotencyKey: "worker" });
  addAgentDagTask({ dag, name: "Reviewer", objective: "Verify evidence", binding: reviewer, role: "reviewer", dependsOn: [work.node.node_id], context: { review_task_id: work.task.task_id }, idempotencyKey: "reviewer" });
  const activities: Array<{ status: string; childSessionId: string | null }> = [];
  const runner = new AgentDagRunner({
    turnHandler: async (input) => {
      const session = getSession(input.sessionId)!;
      assert.equal(session.metadata.subagent, true);
      assert.equal(session.hidden, true);
      assert.equal(input.allowedToolNames?.includes("delegate_task"), false);
      const isWorker = session.metadata.agent_task_id === work.task.task_id;
      const responseText = isWorker
        ? "Worker evidence produced."
        : '{"verdict":"accepted","criteria":[{"name":"evidence","passed":true,"detail":"Evidence is complete."}],"issues":[],"required_revisions":[]}';
      const startedMessage = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "Begin delegated work." } });
      await input.onStarted?.({
        userMessage: startedMessage,
        providerConnectionId: "orchestration-provider",
        model: "orchestration-model",
        checkpointId: `checkpoint_${session.session_id}`,
      });
      await input.onDelta(responseText);
      if (isWorker) {
        await input.onToolProgress?.({
          action_id: "action_worker_read",
          tool_call_id: "tool_call_worker_read",
          tool_name: "workspace_read_text",
          risk_level: "T0",
          status: "running",
          summary: "Reading workspace evidence.",
        });
        await input.onToolProgress?.({
          action_id: "action_worker_read",
          tool_call_id: "tool_call_worker_read",
          tool_name: "workspace_read_text",
          risk_level: "T0",
          status: "succeeded",
          summary: "Workspace evidence read.",
        });
        createSessionAttachment({
          sessionId: session.session_id,
          request: {
            name: "worker-evidence.md",
            storage_uri: "/api/test-artifacts/worker-evidence.md",
            mime_type: "text/markdown",
            size_bytes: 24,
            kind: "document",
            summary: "Worker evidence",
            metadata: { source: "conversation_generated_output" },
          },
        });
      }
      const assistantMessage = createSessionMessage({ session_id: session.session_id, role: "orchestrator", kind: "text", content: { text: responseText } });
      return { session, assistantMessage };
    },
    onNodeActivity: (event) => { activities.push({ status: event.status, childSessionId: event.childSessionId }); },
  });
  const outcome = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(outcome.status, "completed");
  assert.equal((outcome.budget_usage as { tool_rounds: number }).tool_rounds, 0);
  assert.equal(getAgentDag("default", dag.dag_id)?.nodes.every((node) => node.status === "completed"), true);
  assert.equal(listAgentResults(work.task.task_id)[0]?.verification.status, "verified");
  const runs = listAgentRuns("default");
  const dagRuns = runs.filter((run) => run.workflow_run_id === dag.dag_id);
  assert.equal(dagRuns.length, 3);
  const rootRun = dagRuns.find((run) => run.node_run_id === null)!;
  const childRuns = dagRuns.filter((run) => run.node_run_id !== null);
  assert.equal(childRuns.every((run) => Boolean(run.session_id)), true, "child Session ids must be durable while the DAG is running");
  assert.equal(childRuns.every((run) => getSession(run.session_id!)?.hidden === true), true);
  assert.equal(childRuns.every((run) => getSession(run.session_id!)?.status === "completed"), true);
  assert.equal(childRuns.every((run) => getSession(run.session_id!)?.metadata.agent_task_status === "completed"), true);
  assert.equal(childRuns.every((run) => run.parent_agent_run_id === rootRun.agent_run_id), true);
  const workerRun = childRuns.find((run) => run.node_run_id === work.node.node_id)!;
  const workerEvents = listAgentRunEvents({ workspaceId: "default", agentRunId: workerRun.agent_run_id, limit: 100 });
  const workerEventTypes = workerEvents.map((event) => event.type);
  assert.ok(workerEventTypes.includes("task.assigned"));
  assert.ok(workerEventTypes.includes("agent.started"));
  assert.ok(workerEventTypes.includes("checkpoint.saved"));
  assert.ok(workerEventTypes.includes("agent.message.delta"));
  const workerCompletedMessage = workerEvents.find((event) => event.type === "agent.message.completed");
  assert.equal(workerCompletedMessage?.payload.text, "Worker evidence produced.");
  assert.ok(workerEventTypes.includes("tool.started"));
  assert.ok(workerEventTypes.includes("tool.completed"));
  assert.ok(workerEventTypes.includes("artifact.created"));
  assert.ok(workerEventTypes.includes("handoff.returned"));
  assert.ok(workerEventTypes.includes("agent.completed"));
  assert.deepEqual(workerEvents.map((event) => event.sequence), workerEvents.map((_event, index) => index + 1));
  const reviewerRun = childRuns.find((run) => run.node_run_id !== work.node.node_id)!;
  const reviewerEvents = listAgentRunEvents({ workspaceId: "default", agentRunId: reviewerRun.agent_run_id, limit: 100 });
  assert.ok(reviewerEvents.some((event) => event.type === "agent.progress"));
  assert.equal(reviewerEvents.some((event) => event.type === "agent.message.delta"), false, "Reviewer wire JSON must not be exposed as live conversation text.");
  const reviewerCompletedMessage = reviewerEvents.find((event) => event.type === "agent.message.completed");
  assert.equal(typeof reviewerCompletedMessage?.payload.result, "object");
  assert.equal(Object.hasOwn(reviewerCompletedMessage?.payload || {}, "text"), false, "Reviewer wire JSON must not be copied into a text event payload.");
  assert.equal(activities.filter((event) => event.status === "started" && event.childSessionId).length, 2);
  assert.equal(activities.filter((event) => event.status === "completed" && event.childSessionId).length, 2);
  const projectionServer = await startTestServer();
  try {
    const projection = await getJson(`${projectionServer.baseUrl}/api/sessions/${encodeURIComponent(mainSession.session_id)}`);
    assert.equal(projection.status, 200);
    assert.equal(projection.body.agent_dag.dag_id, dag.dag_id, "Session projection must discover its latest DAG without metadata repair.");
    assert.equal(projection.body.agent_delegations.length, 2);
    assert.equal(projection.body.agent_delegations.every((item: { child_session_id?: string }) => Boolean(item.child_session_id)), true);
    assert.equal(projection.body.agent_delegations.every((item: { messages?: unknown[] }) => Array.isArray(item.messages) && item.messages.length > 0), true);
    assert.equal(projection.body.agent_delegations.every((item: { events?: unknown[] }) => Array.isArray(item.events) && item.events.length > 0), true);
    assert.equal(projection.body.agent_delegations.find((item: { node_id?: string }) => item.node_id === work.node.node_id).artifacts.length, 1);

    const summaryProjection = await getJson(
      `${projectionServer.baseUrl}/api/sessions/${encodeURIComponent(mainSession.session_id)}?include=summary`,
    );
    assert.equal(summaryProjection.status, 200);
    assert.equal(summaryProjection.body.agent_delegations.length, 2);
    assert.equal(summaryProjection.body.agent_delegations.every((item: { inspection_loaded?: boolean }) => item.inspection_loaded === false), true);
    assert.equal(summaryProjection.body.agent_delegations.every((item: { messages?: unknown[] }) => Array.isArray(item.messages) && item.messages.length === 0), true);
    assert.equal(summaryProjection.body.agent_delegations.every((item: { actions?: unknown[] }) => Array.isArray(item.actions) && item.actions.length === 0), true);
    assert.equal(summaryProjection.body.agent_delegations.every((item: { events?: unknown[] }) => Array.isArray(item.events) && item.events.length === 0), true);

    const inspection = await getJson(
      `${projectionServer.baseUrl}/api/agent-runs/${encodeURIComponent(workerRun.agent_run_id)}/inspection?message_limit=20&event_limit=50`,
    );
    assert.equal(inspection.status, 200);
    assert.equal(inspection.body.agent_run_id, workerRun.agent_run_id);
    assert.equal(inspection.body.child_session_id, workerRun.session_id);
    assert.equal(inspection.body.messages.length > 0, true);
    assert.equal(inspection.body.events.length > 0, true);
    assert.equal(inspection.body.latest_event_sequence > 0, true);
  } finally {
    await projectionServer.close();
  }
  const messageTypes = listAgentMessages("default", dag.dag_id).map((message) => message.message_type);
  assert.ok(messageTypes.includes("task.accepted"));
  assert.ok(messageTypes.includes("task.result"));
});

test("Agent DAG Runner treats expected artifacts as deliverable metadata, not required JSON fields", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const mainSession = createSession({ title: "Deliverable metadata", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: mainSession.session_id, idempotencyKey: "deliverable-metadata", title: "Deliverable metadata", objective: "Produce an auditable report", orchestratorBinding: main, createdBy: "test" });
  const work = addAgentDagTask({
    dag,
    name: "Prepare report",
    objective: "Prepare the report and attach it.",
    binding: worker,
    expectedOutput: { expected_artifacts: ["agent-report"] },
    idempotencyKey: "prepare-report",
  });
  const runner = new AgentDagRunner({
    turnHandler: async (input) => {
      const prompt = String(input.content || "");
      assert.match(prompt, /Expected deliverables: agent-report/);
      assert.doesNotMatch(prompt, /Return a JSON object matching this output schema/);
      const session = getSession(input.sessionId)!;
      createSessionAttachment({
        sessionId: session.session_id,
        request: {
          name: "agent-report.md",
          storage_uri: "/api/test-artifacts/agent-report.md",
          mime_type: "text/markdown",
          size_bytes: 32,
          kind: "document",
          summary: "Agent report",
          metadata: { source: "conversation_generated_output" },
        },
      });
      const assistantMessage = createSessionMessage({ session_id: session.session_id, role: "orchestrator", kind: "text", content: { text: '{"summary":"Report complete."}' } });
      return { session, assistantMessage };
    },
  });
  const outcome = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(outcome.status, "completed");
  const result = listAgentResults(work.task.task_id)[0]!;
  assert.equal(result.output.summary, "Report complete.");
  assert.equal(result.artifact_refs.length, 1);
  assert.equal(result.artifact_refs[0]?.name, "agent-report.md");
});

test("shared Workspace artifacts require this node's claim or command lineage", async () => {
  resetTestRoot();
  configureAgents();
  upsertAgentDefinition({
    agentId: "worker-agent", name: "Worker Agent", createdBy: "test",
    version: {
      tool_policy: { allowed_tools: ["workspace_read_text", "workspace_apply_operations"], denied_tools: [], max_tool_rounds: 8 },
      workspace_policy: { read: true, write: true, allowed_project_ids: [], write_globs: ["**/*"] },
    },
  });
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  main.tool_policy.allowed_tools = [...new Set([...main.tool_policy.allowed_tools, "workspace_apply_operations"])];
  main.workspace_policy.write = true;
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const session = createSession({ title: "Artifact lineage", provider_connection_id: main.provider_connection_id, model: main.model });
  const workspaceRoot = path.join(TEST_ROOT, "artifact-lineage-workspace");
  fs.mkdirSync(workspaceRoot, { recursive: true });
  registerWorkspaceBinding({ workspaceId: "default", sessionId: session.session_id, desktopInstanceId: "test", capabilityId: "test", rootPath: workspaceRoot, access: "sandbox-write", scope: "session" });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "artifact-lineage", title: "Artifact lineage", objective: "Do not misattribute shared files", orchestratorBinding: main, policy: { max_total_agent_runs: 2 }, createdBy: "test" });
  const writer = addAgentDagTask({ dag, name: "Writer", objective: "Write shared.txt", binding: worker, allowedTools: ["workspace_apply_operations"], idempotencyKey: "artifact-lineage-writer" });
  const nonWriter = addAgentDagTask({ dag, name: "Non-writer", objective: "Create shared.txt", binding: worker, dependsOn: [writer.node.node_id], expectedOutput: { expected_artifacts: ["shared.txt"] }, context: { max_completion_attempts: 1 }, idempotencyKey: "artifact-lineage-non-writer" });
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    const child = getSession(input.sessionId)!;
    if (child.metadata.agent_task_id === writer.task.task_id) {
      applyConversationWorkspaceOperations({ session: child, idempotencyKey: "artifact-lineage-write", operations: [{ kind: "write", path: "shared.txt", content: "written by A" }] });
    }
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: "Work complete." } }) };
  } });

  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "waiting_human");
  const writerResult = listAgentResults(writer.task.task_id).at(-1)!;
  const nonWriterResult = listAgentResults(nonWriter.task.task_id).at(-1)!;
  assert.equal(writerResult.artifact_refs[0]?.name, "shared.txt");
  assert.equal(writerResult.artifact_refs[0]?.producer_agent_run_id, writerResult.agent_run_id);
  assert.equal(nonWriterResult.artifact_refs.some((artifact) => artifact.name === "shared.txt"), false);
  assert.match(String(nonWriterResult.verification.evidence.completion_contract && JSON.stringify(nonWriterResult.verification.evidence.completion_contract)), /shared\.txt/u);
});

test("Agent DAG continues when a Provider only announces future work", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const session = createSession({ title: "Semantic continuation", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "semantic-continuation", title: "Semantic continuation", objective: "Deliver the complete analysis", orchestratorBinding: main, createdBy: "test" });
  const added = addAgentDagTask({ dag, name: "Analyze", objective: "Complete the assigned analysis", binding: worker, idempotencyKey: "semantic-continuation-node" });
  let calls = 0;
  const prompts: string[] = [];
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    calls += 1;
    prompts.push(String(input.content || ""));
    const child = getSession(input.sessionId)!;
    const text = calls === 1 ? "I will now start analyzing the request. Please wait." : "The analysis is complete, with findings, evidence, and a final recommendation.";
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text } }) };
  } });

  const outcome = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(outcome.status, "completed");
  assert.equal(calls, 2);
  assert.match(prompts[1] || "", /Completion contract feedback/u);
  const results = listAgentResults(added.task.task_id);
  assert.equal(results.length, 2);
  assert.equal(results[0]?.status, "blocked");
  assert.equal(results[1]?.status, "completed");
  assert.equal(listAgentDagEvents({ workspaceId: "default", dagId: dag.dag_id }).some((event) => event.type === "node.completion.retry_scheduled"), true);
});

test("a Worker-declared blocked result cannot become completed through diagnostic artifacts", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const session = createSession({ title: "Truthful blocked result", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "truthful-blocked-result", title: "Truthful blocked result", objective: "Verify the target application", orchestratorBinding: main, createdBy: "test" });
  const added = addAgentDagTask({ dag, name: "Verify application", objective: "Verify the application and report blockers", binding: worker, idempotencyKey: "truthful-blocked-result-node" });
  const runner = new AgentDagRunner({ turnHandler: async ({ sessionId }) => {
    const child = getSession(sessionId)!;
    const text = JSON.stringify({
      status: "blocked",
      summary: "Verification is complete and blocked.",
      blockers: ["The required target directory is not present.", "Browser/E2E runner is unavailable, preventing validation."],
    });
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text } }) };
  } });

  const outcome = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  const task = getAgentTask("default", added.task.task_id)!;
  const result = listAgentResults(task.task_id).at(-1)!;
  const run = listAgentRuns("default").find((item) => item.node_run_id === added.node.node_id)!;

  assert.equal(outcome.status, "waiting_human");
  assert.equal(task.status, "blocked");
  assert.equal(result.status, "blocked");
  assert.equal(result.verification.status, "rejected");
  assert.equal(run.status, "waiting_human");
  assert.equal(run.error_code, "agent_reported_blocked");
  const gate = listAgentDagGates("default", dag.dag_id).find((item) => item.node_id === added.node.node_id);
  assert.equal(gate?.category, "completion_contract");
  assert.match(gate?.prompt || "", /not marked complete.*required evidence.*Retry only after supplying/u);
  assert.equal(getAgentDag("default", dag.dag_id)?.nodes.find((node) => node.node_id === added.node.node_id)?.metadata.recovery_reason, "evidence_incomplete");
});

test("structured findings that describe validation limits do not block a completed Agent node", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const session = createSession({ title: "Structured risk findings", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "structured-risk-findings", title: "Structured risk findings", objective: "Record bounded review findings", orchestratorBinding: main, createdBy: "test" });
  const added = addAgentDagTask({ dag, name: "Review evidence", objective: "Return the available findings without changing the workspace", binding: worker, idempotencyKey: "structured-risk-findings-node" });
  const runner = new AgentDagRunner({ turnHandler: async ({ sessionId }) => {
    const child = getSession(sessionId)!;
    const text = JSON.stringify({
      findings: [{ severity: "medium", finding: "The available evidence cannot validate service-level retry behavior." }],
      evidence: [{ source: "DAG state", details: "The orchestration topology was inspected successfully." }],
      read_only_confirmed: true,
    });
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text } }) };
  } });

  const outcome = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  const task = getAgentTask("default", added.task.task_id)!;
  const result = listAgentResults(task.task_id).at(-1)!;

  assert.equal(outcome.status, "completed");
  assert.equal(task.status, "completed");
  assert.equal(result.status, "completed");
  assert.equal(result.verification.status, "verified");
});

test("DAG normalization treats state source descriptors as mappings rather than object input schemas", () => {
  const definition = normalizeDagDefinition({
    schema_version: 1,
    definition_id: "state-source-input-contract",
    revision: 1,
    source: { kind: "model", template_id: null, message_id: null },
    title: "State source input contract",
    objective: "Pass upstream evidence to the next Agent",
    nodes: [{
      node_id: "backend",
      name: "Backend",
      kind: "agent_task",
      objective: "Review evidence",
      agent_selector: { agent_id: "worker-agent", agent_version: null, role: "worker", capability_tags: [] },
      depends_on: [],
      join_policy: "all",
      join_quorum: null,
      condition: null,
      state_input: { research_evidence: "research.evidence" },
      state_output: [],
      human_gate: null,
      loop: null,
      retry_policy: { max_attempts: 1, backoff_seconds: 0 },
      allowed_tools: [],
      allowed_skills: [],
      input_contract: { research_evidence: { source: "state.research.evidence" } },
      output_contract: {},
      acceptance_criteria: [],
      verification_steps: [],
      autonomy_mode: "assisted",
      max_tool_rounds: null,
      max_runtime_seconds: null,
      reviewer_node_id: null,
      metadata: {},
    }],
    edges: [],
    state_schema: {},
    initial_state: {},
    policy: {},
    metadata: {},
    created_at: new Date().toISOString(),
  });

  assert.deepEqual(definition.nodes[0]?.input_contract, { research_evidence: {} });
});

test("DAG normalization hydrates null state containers without inventing scalar defaults", () => {
  const definition = normalizeDagDefinition({
    schema_version: 1,
    definition_id: "null-state-containers",
    revision: 1,
    source: { kind: "model", template_id: null, message_id: null },
    title: "Null state containers",
    objective: "Normalize model-authored state placeholders",
    nodes: [{
      node_id: "worker",
      name: "Worker",
      kind: "agent_task",
      objective: "Perform the work",
      agent_selector: { agent_id: "worker-agent", agent_version: null, role: "worker", capability_tags: [] },
      depends_on: [],
      join_policy: "all",
      join_quorum: null,
      condition: null,
      state_input: {},
      state_output: [],
      human_gate: null,
      loop: null,
      retry_policy: { max_attempts: 1, backoff_seconds: 0 },
      allowed_tools: [],
      allowed_skills: [],
      input_contract: {},
      output_contract: {},
      acceptance_criteria: [],
      verification_steps: [],
      autonomy_mode: "assisted",
      max_tool_rounds: null,
      max_runtime_seconds: null,
      reviewer_node_id: null,
      metadata: {},
    }],
    edges: [],
    state_schema: {
      type: "object",
      properties: {
        object_slot: { type: "object" },
        nested: { type: "object", properties: { child: { type: "object" } } },
        array_slot: { type: "array", items: { type: "object" } },
        scalar_slot: { type: "string" },
        nullable_slot: { type: ["object", "null"] },
      },
    },
    initial_state: {
      object_slot: null,
      nested: { child: null },
      array_slot: null,
      scalar_slot: null,
      nullable_slot: null,
    },
    policy: {},
    metadata: {},
    created_at: new Date().toISOString(),
  });

  assert.deepEqual(definition.initial_state, {
    object_slot: {},
    nested: { child: {} },
    array_slot: [],
    nullable_slot: null,
  });
});

test("Planner fallback is visibly blocked at Proposal confirmation", async () => {
  resetTestRoot();
  configureAgents();
  const session = authorizeDagSession(createSession({
    title: "Planner fallback gate",
    provider_connection_id: "orchestration-provider",
    model: "orchestration-model",
    agent_id: "default-agent",
  }), "Create a one-step DAG Proposal.");
  const proposed = await executeConversationTool({
    session,
    call: {
      id: "planner-fallback-proposal",
      name: "dag_propose",
      arguments: {
        title: "Planner fallback gate",
        objective: "Create a one-step DAG Proposal.",
        idempotency_key: "planner-fallback-proposal",
        nodes: [{ node_id: "work", name: "Work", kind: "agent_task", objective: "Do the work", agent_id: "worker-agent", role: "worker", depends_on: [] }],
      },
    },
  });
  const proposalId = String((proposed.content.proposal as { proposal_id?: string })?.proposal_id || "");
  updateDagProposal(session.session_id, proposalId, (current) => ({
    ...current,
    status: "review_ready",
    planner_context: { ...current.planner_context, fallback_used: true, fallback_reason: "Selected Provider timed out." },
  }));
  const server = await startTestServer();
  try {
    const confirmed = await postJson(`${server.baseUrl}/api/sessions/${session.session_id}/dag-proposals/${proposalId}/confirm`, { confirmed_by: "test", start: true });
    assert.equal(confirmed.status, 409, JSON.stringify(confirmed.body));
    assert.equal(confirmed.body.code, "dag_planner_fallback_blocked");
    assert.match(String(confirmed.body.message || ""), /未使用所选模型/u);
    const persisted = getDagProposal(session.session_id, proposalId)!;
    assert.equal(persisted.status, "draft");
    assert.ok(persisted.warnings.some((warning) => warning.includes("未使用所选模型")));
    assert.equal(persisted.compiled_agent_dag_id, null);
  } finally {
    await server.close();
  }
});

test("Agent DAG retries a partial deliverable set and completes only after every file exists", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const session = createSession({ title: "Deliverable continuation", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "deliverable-continuation", title: "Deliverable continuation", objective: "Create both requested files", orchestratorBinding: main, createdBy: "test" });
  const added = addAgentDagTask({ dag, name: "Create files", objective: "Create the Excel and PDF files", binding: worker, expectedOutput: { expected_artifacts: ["seasonal-guide.xlsx", "seasonal-guide.pdf"] }, idempotencyKey: "deliverable-continuation-node" });
  let calls = 0;
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    calls += 1;
    const child = getSession(input.sessionId)!;
    createSessionAttachment({ sessionId: child.session_id, request: { name: "seasonal-guide.xlsx", storage_uri: `/api/test-artifacts/seasonal-guide-${calls}.xlsx`, mime_type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", size_bytes: 128, kind: "spreadsheet", summary: "Seasonal guide spreadsheet", metadata: { source: "conversation_generated_output" } } });
    if (calls === 2) {
      createSessionAttachment({ sessionId: child.session_id, request: { name: "seasonal-guide.pdf", storage_uri: "/api/test-artifacts/seasonal-guide.pdf", mime_type: "application/pdf", size_bytes: 256, kind: "document", summary: "Seasonal guide PDF", metadata: { source: "conversation_generated_output" } } });
    }
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: "The requested files are complete." } }) };
  } });

  const outcome = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(outcome.status, "completed");
  assert.equal(calls, 2);
  assert.equal(listAgentResults(added.task.task_id)[0]?.verification.status, "rejected");
  assert.deepEqual(listAgentResults(added.task.task_id).at(-1)?.artifact_refs.map((artifact) => artifact.name).sort(), ["seasonal-guide.pdf", "seasonal-guide.xlsx"]);
});

test("Agent DAG waits for a human decision instead of completing after its continuation budget is exhausted", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const session = createSession({ title: "Continuation limit", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "continuation-limit", title: "Continuation limit", objective: "Create the required report", orchestratorBinding: main, createdBy: "test" });
  const added = addAgentDagTask({ dag, name: "Create report", objective: "Create the required report", binding: worker, expectedOutput: { expected_artifacts: ["required-report.pdf"] }, context: { max_completion_attempts: 2 }, idempotencyKey: "continuation-limit-node" });
  let calls = 0;
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    calls += 1;
    const child = getSession(input.sessionId)!;
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: "The report is complete." } }) };
  } });

  const outcome = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(outcome.status, "waiting_human");
  assert.equal(calls, 2);
  assert.equal(getAgentTask("default", added.task.task_id)?.status, "blocked");
  const gate = listAgentDagGates("default", dag.dag_id)[0];
  assert.ok(gate);
  assert.match(gate?.prompt || "", /required-report\.pdf/u);
  assert.equal(getAgentDag("default", dag.dag_id)?.status, "waiting_human");
});

test("Agent DAG stops repeating a completion retry that makes no progress", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const session = createSession({ title: "No-progress completion", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "no-progress-completion", title: "No-progress completion", objective: "Create the required report", orchestratorBinding: main, createdBy: "test" });
  const added = addAgentDagTask({ dag, name: "Create report", objective: "Create the required report", binding: worker, expectedOutput: { expected_artifacts: ["required-report.pdf"] }, context: { max_completion_attempts: 8 }, idempotencyKey: "no-progress-node" });
  let calls = 0;
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    calls += 1;
    const child = getSession(input.sessionId)!;
    // Identical reply every attempt: same declared output, same missing
    // deliverable. This is business no-progress, not a transport blip.
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: "The report is complete." } }) };
  } });

  const outcome = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(outcome.status, "waiting_human");
  // The first attempt establishes the baseline; the next two identical repeats
  // cross the default no-progress threshold (2) and stop before the 8-attempt
  // completion budget is exhausted.
  assert.equal(calls, 3);
  assert.equal(getAgentTask("default", added.task.task_id)?.status, "blocked");
  assert.equal(getAgentDag("default", dag.dag_id)?.status, "waiting_human");
  const gate = listAgentDagGates("default", dag.dag_id)[0];
  assert.ok(gate);
  assert.match(gate?.prompt || "", /no new progress/i);
});

test("concurrent scheduler back-fills a freed slot instead of waiting for the whole wave", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const session = createSession({ title: "Back-fill", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "back-fill", title: "Back-fill", objective: "Run three independent roots under a concurrency of two", orchestratorBinding: main, policy: { max_concurrency: 2 }, createdBy: "test" });
  const a = addAgentDagTask({ dag, name: "A", objective: "Short root", binding: worker, idempotencyKey: "back-fill-a" });
  const b = addAgentDagTask({ dag, name: "B", objective: "Long root", binding: worker, idempotencyKey: "back-fill-b" });
  const c = addAgentDagTask({ dag, name: "C", objective: "Short root", binding: worker, idempotencyKey: "back-fill-c" });

  let releaseB!: () => void;
  const bGate = new Promise<void>((resolve) => { releaseB = resolve; });
  let markBStarted!: () => void;
  const bStarted = new Promise<void>((resolve) => { markBStarted = resolve; });
  let markCStarted!: () => void;
  const cStarted = new Promise<void>((resolve) => { markCStarted = resolve; });

  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    const child = getSession(input.sessionId)!;
    const taskId = String(child.metadata.agent_task_id || "");
    if (taskId === b.task.task_id) {
      markBStarted();
      await bGate;
    } else if (taskId === c.task.task_id) {
      markCStarted();
    }
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: "done." } }) };
  } });

  const running = runner.run({ workspaceId: "default", dagId: dag.dag_id });
  await bStarted;
  // C must start as soon as A frees a slot, while B is still blocked on its
  // turn. A wave/barrier would leave C queued until B also finished.
  const cStartedWhileBBlocked = await Promise.race([
    cStarted.then(() => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 3000)),
  ]);
  releaseB();
  const outcome = await running;
  assert.equal(outcome.status, "completed");
  assert.equal(cStartedWhileBBlocked, true, "C must back-fill A's freed slot before B finishes");
});

test("concurrent node failure persists its current DAG node after a sibling completion refresh", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const session = createSession({ title: "Concurrent failure", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "concurrent-failure", title: "Concurrent failure", objective: "Persist a sibling failure", orchestratorBinding: main, policy: { max_concurrency: 2 }, createdBy: "test" });
  const complete = addAgentDagTask({ dag, name: "Complete", objective: "Complete first", binding: worker, idempotencyKey: "concurrent-complete" });
  const fail = addAgentDagTask({ dag, name: "Fail", objective: "Fail after completion", binding: worker, idempotencyKey: "concurrent-fail" });
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    const child = getSession(input.sessionId)!;
    if (String(child.metadata.agent_task_id) === fail.task.task_id) {
      const deadline = Date.now() + 3_000;
      while (getAgentDag("default", dag.dag_id)?.nodes.find((node) => node.node_id === complete.node.node_id)?.status !== "completed") {
        assert.ok(Date.now() < deadline, "completion must persist before the sibling failure");
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      throw new Error("expected sibling failure");
    }
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: "done." } }) };
  } });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "failed");
  const persisted = getAgentDag("default", dag.dag_id)!;
  assert.equal(persisted.nodes.find((node) => node.node_id === complete.node.node_id)?.status, "completed");
  assert.equal(persisted.nodes.find((node) => node.node_id === fail.node.node_id)?.status, "failed");
  assert.equal(getAgentTask("default", fail.task.task_id)?.status, "failed");
});

test("multi-Agent coding DAG shares one authorized sandbox and finalizes one parent Change Set", async () => {
  resetTestRoot();
  configureAgents();
  upsertAgentDefinition({ agentId: "frontend-agent", name: "Frontend Agent", createdBy: "test", version: { role: "specialist", model_policy: { deployment_id: null, provider_connection_id: "orchestration-provider", model: "orchestration-model", allow_runtime_override: false }, tool_policy: { allowed_tools: ["workspace_read_text", "workspace_search", "workspace_apply_operations"], denied_tools: [], max_tool_rounds: 8 }, workspace_policy: { read: true, write: true, allowed_project_ids: [] }, autonomy_ceiling: "autopilot" } });
  upsertAgentDefinition({ agentId: "backend-agent", name: "Backend Agent", createdBy: "test", version: { role: "specialist", model_policy: { deployment_id: null, provider_connection_id: "orchestration-provider", model: "orchestration-model", allow_runtime_override: false }, tool_policy: { allowed_tools: ["workspace_read_text", "workspace_search", "workspace_apply_operations"], denied_tools: [], max_tool_rounds: 8 }, workspace_policy: { read: true, write: true, allowed_project_ids: [] }, autonomy_ceiling: "autopilot" } });
  upsertAgentDefinition({ agentId: "test-agent", name: "Test Agent", createdBy: "test", version: { role: "specialist", model_policy: { deployment_id: null, provider_connection_id: "orchestration-provider", model: "orchestration-model", allow_runtime_override: false }, tool_policy: { allowed_tools: ["workspace_read_text", "workspace_search", "workspace_apply_operations"], denied_tools: [], max_tool_rounds: 8 }, workspace_policy: { read: true, write: true, allowed_project_ids: [] }, autonomy_ceiling: "autopilot" } });
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const session = createSession({ title: "Shared coding DAG", provider_connection_id: main.provider_connection_id, model: main.model, agent_id: "default-agent" });
  const workspaceRoot = fs.mkdtempSync(path.join(TEST_ROOT, "shared-agent-workspace-"));
  registerWorkspaceBinding({ workspaceId: "default", sessionId: session.session_id, desktopInstanceId: "test-desktop", capabilityId: "test-capability", rootPath: workspaceRoot, access: "sandbox-write", scope: "session" });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "proposal:shared-coding", title: "Medium system", objective: "Build and review a medium system", orchestratorBinding: main, policy: { max_concurrency: 2, require_reviewer: true }, createdBy: "test" });
  const backend = addAgentDagTask({ dag, name: "Backend", objective: "Create backend", binding: createAgentBindingSnapshot({ agentId: "backend-agent" }), requestedAutonomy: "autopilot", allowedTools: ["workspace_apply_operations"], idempotencyKey: "shared-backend" });
  const frontend = addAgentDagTask({ dag, name: "Frontend", objective: "Create frontend", binding: createAgentBindingSnapshot({ agentId: "frontend-agent" }), requestedAutonomy: "autopilot", allowedTools: ["workspace_apply_operations"], idempotencyKey: "shared-frontend" });
  const tests = addAgentDagTask({ dag, name: "Tests", objective: "Inspect both implementations and create tests", binding: createAgentBindingSnapshot({ agentId: "test-agent" }), requestedAutonomy: "autopilot", allowedTools: ["workspace_search", "workspace_apply_operations"], dependsOn: [backend.node.node_id, frontend.node.node_id], idempotencyKey: "shared-tests" });
  addAgentDagTask({ dag, name: "Review", objective: "Review the complete shared workspace", binding: createAgentBindingSnapshot({ agentId: "reviewer-agent" }), role: "reviewer", allowedTools: ["workspace_search"], dependsOn: [tests.node.node_id], context: { review_task_id: tests.task.task_id }, idempotencyKey: "shared-review" });
  let finalizedChanges = 0;
  const runner = new AgentDagRunner({
    turnHandler: async (input) => {
      const child = getSession(input.sessionId)!;
      assert.equal(child.metadata.coding_workspace_owner_session_id, session.session_id);
      const taskId = String(child.metadata.agent_task_id || "");
      if (taskId === backend.task.task_id) {
        applyConversationWorkspaceOperations({ session: child, idempotencyKey: "backend-v1", operations: [{ kind: "write", path: "server/api.js", content: "export const api = 'ready';\n" }] });
      } else if (taskId === frontend.task.task_id) {
        applyConversationWorkspaceOperations({ session: child, idempotencyKey: "frontend-v1", operations: [{ kind: "write", path: "web/app.js", content: "export const ui = 'ready';\n" }] });
      } else {
        if (taskId === tests.task.task_id) {
          const prompt = String(input.content || "");
          assert.match(prompt, /Direct dependency results \(durable Control Plane records\)/);
          assert.match(prompt, /backend_status/);
          assert.match(prompt, /frontend_status/);
        }
        const visible = await searchConversationWorkspace({ session: child, query: "ready" });
        assert.equal((visible.results as unknown[]).length >= 2, true);
        if (taskId === tests.task.task_id) {
          applyConversationWorkspaceOperations({ session: child, idempotencyKey: "tests-v1", operations: [{ kind: "write", path: "test/system.test.js", content: "// backend and frontend contract test\n" }] });
        }
      }
      const text = taskId === tests.task.task_id
        ? '{"test_status":"passed"}'
        : taskId === backend.task.task_id
          ? '{"backend_status":"ready"}'
          : taskId === frontend.task.task_id
            ? '{"frontend_status":"ready"}'
            : '{"verdict":"accepted","criteria":[{"name":"shared workspace","passed":true,"detail":"All files visible"}],"issues":[],"required_revisions":[]}';
      return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text } }) };
    },
    onDagFinished: ({ sessionId }) => {
      const changeSet = finalizeConversationCodingTransaction(getSession(sessionId)!);
      finalizedChanges = changeSet?.changes.length || 0;
    },
  });
  const outcome = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(outcome.status, "completed");
  assert.equal(finalizedChanges, 3);
  assert.equal(fs.readdirSync(workspaceRoot).length, 0, "Source Workspace must remain unchanged until Change Set approval.");
  const server = await startTestServer();
  try {
    const visibleSessions = await getJson(`${server.baseUrl}/api/sessions`);
    assert.equal(visibleSessions.body.items.some((item: { title?: string }) => item.title?.startsWith("[Sub Agent]")), false);
  } finally {
    await server.close();
  }
});

test("write-capable Agent DAG nodes cannot complete from a claim without workspace evidence", async () => {
  resetTestRoot();
  configureAgents();
  upsertAgentDefinition({
    agentId: "evidence-writer",
    name: "Evidence Writer",
    createdBy: "test",
    version: {
      role: "specialist",
      model_policy: { deployment_id: null, provider_connection_id: "orchestration-provider", model: "orchestration-model", allow_runtime_override: false },
      tool_policy: { allowed_tools: ["workspace_apply_operations"], denied_tools: [], max_tool_rounds: 4 },
      workspace_policy: { read: true, write: true, allowed_project_ids: [] },
      autonomy_ceiling: "assisted",
    },
  });
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  main.tool_policy.allowed_tools = [...new Set([...main.tool_policy.allowed_tools, "workspace_apply_operations"])];
  main.workspace_policy.write = true;
  const session = createSession({ title: "Evidence guard", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "evidence-guard", title: "Evidence guard", objective: "Create a real file", orchestratorBinding: main, createdBy: "test" });
  const added = addAgentDagTask({
    dag,
    name: "Write output",
    objective: "Create output.txt",
    binding: createAgentBindingSnapshot({ agentId: "evidence-writer" }),
    requestedAutonomy: "assisted",
    allowedTools: ["workspace_apply_operations"],
    expectedOutput: { type: "object", properties: { files: { type: "array", items: { type: "string" } }, summary: { type: "string" } }, required: ["files", "summary"] },
    acceptanceCriteria: ["Creates real file output.txt"],
    idempotencyKey: "evidence-write",
  });
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    const child = getSession(input.sessionId)!;
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: '{"files":[],"summary":"The file was created."}' } }) };
  } });

  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "failed");
  const failedRun = listAgentRuns("default").find((run) => run.node_run_id === added.node.node_id);
  assert.equal(failedRun?.error_code, "agent_execution_evidence_missing");
  assert.match(failedRun?.error_message || "", /returned no files/u);
});

test("Reviewer cannot accept a node backed only by failed command evidence", async () => {
  resetTestRoot();
  configureAgents();
  upsertAgentDefinition({
    agentId: "command-tester",
    name: "Command Tester",
    createdBy: "test",
    version: {
      role: "specialist",
      model_policy: { deployment_id: null, provider_connection_id: "orchestration-provider", model: "orchestration-model", allow_runtime_override: false },
      tool_policy: { allowed_tools: ["workspace_run_command"], denied_tools: [], max_tool_rounds: 4 },
      workspace_policy: { read: true, write: true, allowed_project_ids: [] },
      autonomy_ceiling: "assisted",
    },
  });
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  main.tool_policy.allowed_tools = [...new Set([...main.tool_policy.allowed_tools, "workspace_run_command"])];
  main.workspace_policy.write = true;
  const session = createSession({ title: "Failed command evidence", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "failed-command-evidence", title: "Failed command evidence", objective: "Reject false test claims", orchestratorBinding: main, policy: { require_reviewer: true }, createdBy: "test" });
  const work = addAgentDagTask({
    dag,
    name: "Run tests",
    objective: "Run npm test and report the result",
    binding: createAgentBindingSnapshot({ agentId: "command-tester" }),
    requestedAutonomy: "assisted",
    allowedTools: ["workspace_run_command"],
    expectedOutput: { type: "object", properties: { passed: { type: "boolean" } }, required: ["passed"] },
    acceptanceCriteria: ["Run the test command successfully."],
    verificationSteps: ["Execute npm test."],
    idempotencyKey: "failed-command-work",
  });
  addAgentDagTask({ dag, name: "Review tests", objective: "Accept only verified test evidence", binding: createAgentBindingSnapshot({ agentId: "reviewer-agent" }), role: "reviewer", kind: "reviewer", dependsOn: [work.node.node_id], context: { review_task_id: work.task.task_id }, idempotencyKey: "failed-command-reviewer" });
  let reviewerCalls = 0;
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    const child = getSession(input.sessionId)!;
    if (child.metadata.agent_task_id === work.task.task_id) {
      const action = createConversationAction({ workspaceId: "default", sessionId: child.session_id, toolCallId: "failed-test", toolName: "workspace_run_command", arguments: { command: "npm", args: ["test"] }, riskLevel: "T2", executor: "runtime-worker" });
      completeConversationAction({ action, result: { ok: false, command: "npm", exit_code: 1, stdout: "", stderr: "FAIL" }, errorCode: "workspace_command_exit_nonzero" });
      return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: '{"passed":true}' } }) };
    }
    reviewerCalls += 1;
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: '{"verdict":"accepted","criteria":[],"issues":[],"required_revisions":[]}' } }) };
  } });

  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "failed");
  assert.equal(reviewerCalls, 0);
  const failedRun = listAgentRuns("default").find((run) => run.node_run_id === work.node.node_id);
  assert.equal(failedRun?.error_code, "agent_execution_evidence_missing");
  assert.match(failedRun?.error_message || "", /no workspace_run_command action succeeded/u);
});

test("revised write-capable node carries workspace evidence across completion attempts", async () => {
  resetTestRoot();
  configureAgents();
  upsertAgentDefinition({
    agentId: "evidence-writer",
    name: "Evidence Writer",
    createdBy: "test",
    version: {
      role: "specialist",
      model_policy: { deployment_id: null, provider_connection_id: "orchestration-provider", model: "orchestration-model", allow_runtime_override: false },
      tool_policy: { allowed_tools: ["workspace_apply_operations"], denied_tools: [], max_tool_rounds: 4 },
      workspace_policy: { read: true, write: true, allowed_project_ids: [] },
      autonomy_ceiling: "assisted",
    },
  });
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  main.tool_policy.allowed_tools = [...new Set([...main.tool_policy.allowed_tools, "workspace_apply_operations"])];
  main.workspace_policy.write = true;
  const session = createSession({ title: "Evidence revision", provider_connection_id: main.provider_connection_id, model: main.model });
  const workspaceRoot = path.join(TEST_ROOT, "evidence-revision-workspace");
  fs.mkdirSync(workspaceRoot, { recursive: true });
  registerWorkspaceBinding({ workspaceId: "default", sessionId: session.session_id, desktopInstanceId: "test", capabilityId: "test", rootPath: workspaceRoot, access: "sandbox-write", scope: "session" });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "evidence-revision", title: "Evidence revision", objective: "Create a real file", orchestratorBinding: main, createdBy: "test" });
  const added = addAgentDagTask({
    dag,
    name: "Write output",
    objective: "Create output.txt",
    binding: createAgentBindingSnapshot({ agentId: "evidence-writer" }),
    requestedAutonomy: "assisted",
    allowedTools: ["workspace_apply_operations"],
    expectedOutput: { type: "object", properties: { files: { type: "array", items: { type: "string" } }, summary: { type: "string" } }, required: ["files", "summary"] },
    acceptanceCriteria: ["Creates real file output.txt"],
    idempotencyKey: "evidence-revision-write",
  });
  let calls = 0;
  let successfulActionId = "";
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    calls += 1;
    const child = getSession(input.sessionId)!;
    if (calls === 1) {
      // First attempt writes the file and returns an incomplete contract so the
      // runner schedules a revision. The write evidence lives only in this
      // attempt's child session.
      const action = createConversationAction({ workspaceId: "default", sessionId: child.session_id, toolCallId: "write-output", toolName: "workspace_apply_operations", arguments: { idempotency_key: "write-output", operations: [{ kind: "write", path: "output.txt", content: "hello" }] }, idempotencyKey: "write-output", riskLevel: "T2", executor: "runtime-worker" });
      const result = applyConversationWorkspaceOperations({ session: child, idempotencyKey: "write-output", operations: [{ kind: "write", path: "output.txt", content: "hello" }] });
      assert.equal(result.ok, true);
      completeConversationAction({ action, result });
      successfulActionId = action.action_id;
      return {
        session: child,
        assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: '{"files":["output.txt"],"summary":"written"}' } }),
        providerEvidence: { response_source: "provider", provider: "glm", model: "orchestration-model", usage: { input_tokens: 10, output_tokens: 5 }, completion_contract: { status: "incomplete", reason: "needs a verification pass" } } as never,
      };
    }
    // Revision only verifies the existing file (no workspace_apply_operations)
    // but must still satisfy the evidence contract from the earlier attempt.
    const transaction = getConversationCodingTransaction(session.session_id)!;
    assert.equal(fs.readFileSync(path.join(transaction.sandbox_root, "output.txt"), "utf8"), "hello");
    return {
      session: child,
      assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: '{"files":["output.txt"],"summary":"verified"}' } }),
      providerEvidence: { response_source: "provider", provider: "glm", model: "orchestration-model", usage: { input_tokens: 10, output_tokens: 5 }, completion_contract: { status: "satisfied", reason: "" } } as never,
    };
  } });

  const outcome = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(outcome.status, "completed");
  assert.equal(calls, 2);
  const attempts = listAgentRuns("default")
    .filter((run) => run.node_run_id === added.node.node_id)
    .sort((left, right) => left.attempt - right.attempt);
  assert.deepEqual(attempts.map((run) => run.execution_origin), ["initial", "revision"]);
  assert.deepEqual(listAgentResults(added.task.task_id).at(-1)?.evidence_refs, [successfulActionId]);
});

test("an incomplete completion attempt emits an incomplete activity instead of completed", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const session = createSession({ title: "Retry activity status", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "retry-activity-status", title: "Retry activity status", objective: "Produce a deliverable", orchestratorBinding: main, createdBy: "test" });
  addAgentDagTask({ dag, name: "Worker", objective: "Produce a deliverable", binding: worker, idempotencyKey: "retry-activity-status-worker" });
  const activities: Array<{ status: string }> = [];
  let calls = 0;
  const runner = new AgentDagRunner({
    turnHandler: async (input) => {
      calls += 1;
      const child = getSession(input.sessionId)!;
      return {
        session: child,
        assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: calls === 1 ? '{"result":"incomplete"}' : '{"result":"done"}' } }),
        providerEvidence: { response_source: "provider", provider: "glm", model: "orchestration-model", usage: { input_tokens: 10, output_tokens: 5 }, completion_contract: calls === 1 ? { status: "incomplete", reason: "needs another pass" } : { status: "satisfied", reason: "" } } as never,
      };
    },
    onNodeActivity: (event) => { activities.push({ status: event.status }); },
  });
  const outcome = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(outcome.status, "completed");
  assert.equal(calls, 2);
  // Each attempt emits a "started" activity followed by one terminal activity.
  // The first attempt is incomplete (a revision is scheduled), never "completed".
  const terminal = activities.filter((activity) => activity.status !== "started").map((activity) => activity.status);
  assert.deepEqual(terminal, ["incomplete", "completed"]);
});

test("persistent Agent DAG lease prevents duplicate execution across Runner instances", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const session = createSession({ title: "Lease test", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "lease-dag", title: "Lease DAG", objective: "Run once", orchestratorBinding: main, createdBy: "test" });
  addAgentDagTask({ dag, name: "Worker", objective: "Execute once", binding: worker, idempotencyKey: "lease-worker" });
  let calls = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let started!: () => void;
  const startedPromise = new Promise<void>((resolve) => { started = resolve; });
  const handler = async (input: Parameters<ConstructorParameters<typeof AgentDagRunner>[0]["turnHandler"]>[0]) => {
    calls += 1;
    started();
    await gate;
    const child = getSession(input.sessionId)!;
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: "Completed once." } }) };
  };
  const firstRunner = new AgentDagRunner({ turnHandler: handler, ownerId: "instance-a", leaseTtlMs: 5_000 });
  const secondRunner = new AgentDagRunner({ turnHandler: handler, ownerId: "instance-b", leaseTtlMs: 5_000 });
  const first = firstRunner.run({ workspaceId: "default", dagId: dag.dag_id });
  await startedPromise;
  const duplicate = await secondRunner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(duplicate.already_running, true);
  assert.equal(duplicate.lease_held, true);
  assert.equal(calls, 1);
  assert.equal(getAgentDagLease("default", dag.dag_id)?.owner_id, "instance-a");
  release();
  assert.equal((await first).status, "completed");
  assert.equal(calls, 1);
  assert.equal(getAgentDagLease("default", dag.dag_id)?.status, "released");
  assert.equal(listAgentRuns("default").filter((run) => run.workflow_run_id === dag.dag_id).length, 2);
});

test("legacy WorkflowTemplate compiles into the canonical AgentDag definition shape", () => {
  resetTestRoot();
  const definition = dagDefinitionFromWorkflowTemplate({
    template: {
      template_id: "legacy-template",
      version: 3,
      name: "Legacy workflow",
      status: "published",
      description: "Convert this workflow once",
      workspace_scope: "default",
      input_schema: {},
      policy: { max_parallel_nodes: 2, default_timeout_seconds: 300, budget_policy: {}, approval_policy: {} },
      agent_profile_bindings: {},
      nodes: [
        { id: "research", name: "Research", type: "agent_task", agent_profile: "worker-agent", allowed_skills: [], config: {}, retry_policy: { max_attempts: 3, backoff_seconds: 7 }, timeout_seconds: 300, parallelism: 1, approval_kind: null, human_input_schema: null },
        { id: "review", name: "Review", type: "approval", agent_profile: "reviewer-agent", allowed_skills: [], config: {}, retry_policy: { max_attempts: 1, backoff_seconds: 0 }, timeout_seconds: 300, parallelism: 1, approval_kind: "human_review", human_input_schema: null },
      ],
      edges: [{ from: "research", to: "review", condition: null, label: null }],
      metadata: {},
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      published_at: new Date().toISOString(),
    },
  });
  assert.equal(definition.source.kind, "template");
  assert.equal(definition.source.template_id, "legacy-template");
  assert.deepEqual(definition.nodes.map((node) => node.depends_on), [[], ["research"]]);
  assert.deepEqual(definition.nodes[0]?.retry_policy, { max_attempts: 3, backoff_seconds: 7 });
  assert.equal(definition.nodes[1]?.kind, "human_gate");
});

test("WorkflowTemplate preserves the published Agent role in its canonical selector", () => {
  resetTestRoot();
  configureAgents();
  const connectionId = createAgentBindingSnapshot({ agentId: "worker-agent" }).provider_connection_id;
  upsertAgentDefinition({
    agentId: "specialist-agent",
    name: "Specialist Agent",
    createdBy: "test",
    version: {
      role: "specialist",
      model_policy: { deployment_id: null, provider_connection_id: connectionId, model: "orchestration-model", allow_runtime_override: false },
      tool_policy: { allowed_tools: ["workspace_read_text"], denied_tools: [], max_tool_rounds: 4 },
      workspace_policy: { read: true, write: false, allowed_project_ids: [] },
    },
  });
  const definition = dagDefinitionFromWorkflowTemplate({
    template: {
      template_id: "specialist-template",
      version: 1,
      name: "Specialist workflow",
      status: "published",
      description: "Execute a specialist step",
      workspace_scope: "default",
      input_schema: {},
      policy: { max_parallel_nodes: 1, default_timeout_seconds: 300, budget_policy: {}, approval_policy: {} },
      agent_profile_bindings: {},
      nodes: [
        { id: "specialist", name: "Specialist", type: "agent_task", agent_id: "specialist-agent", agent_binding_snapshot: null, allowed_skills: [], config: {}, retry_policy: { max_attempts: 1, backoff_seconds: 0 }, timeout_seconds: 300, parallelism: 1, approval_kind: null, human_input_schema: null },
      ],
      edges: [],
      metadata: {},
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      published_at: new Date().toISOString(),
    },
  });

  assert.equal(definition.nodes[0]?.agent_selector?.agent_id, "specialist-agent");
  assert.equal(definition.nodes[0]?.agent_selector?.role, "specialist");
});

test("Workflow compilation inherits Agent tools only when the node has no explicit tool restriction", () => {
  resetTestRoot();
  configureAgents();
  upsertAgentDefinition({
    agentId: "workflow-write-agent",
    name: "Workflow Write Agent",
    createdBy: "test",
    version: {
      role: "specialist",
      model_policy: { routing_mode: "pinned", deployment_id: null, provider_connection_id: "orchestration-provider", model: "orchestration-model", allow_runtime_override: false },
      tool_policy: { allowed_tools: ["workspace_read_text", "workspace_apply_operations"], denied_tools: [], max_tool_rounds: 8 },
      workspace_policy: { read: true, write: true, allowed_project_ids: [] },
    },
  });
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  main.tool_policy.allowed_tools = [...new Set([...main.tool_policy.allowed_tools, "workspace_apply_operations"])];
  main.workspace_policy.write = true;
  const session = createSession({ title: "Workflow permissions", provider_connection_id: main.provider_connection_id, model: main.model });
  const definition = dagDefinitionFromWorkflowTemplate({
    template: {
      template_id: "workflow-permission-inheritance",
      version: 1,
      name: "Workflow permission inheritance",
      status: "published",
      description: "Run two independent permission cases.",
      workspace_scope: "default",
      input_schema: {},
      policy: { max_parallel_nodes: 4, default_timeout_seconds: 300, budget_policy: {}, approval_policy: {} },
      agent_profile_bindings: {},
      nodes: [
        { id: "inherit", name: "Inherit tools", type: "agent_task", agent_id: "workflow-write-agent", agent_binding_snapshot: null, allowed_skills: [], config: {}, retry_policy: { max_attempts: 1, backoff_seconds: 0 }, timeout_seconds: 300, parallelism: 1, approval_kind: null, human_input_schema: null },
        { id: "deny", name: "Deny tools", type: "agent_task", agent_id: "workflow-write-agent", agent_binding_snapshot: null, allowed_skills: [], config: { allowed_tools: [] }, retry_policy: { max_attempts: 1, backoff_seconds: 0 }, timeout_seconds: 300, parallelism: 1, approval_kind: null, human_input_schema: null },
      ],
      edges: [],
      metadata: {},
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      published_at: new Date().toISOString(),
    },
  });
  assert.equal(definition.nodes[0]?.metadata.allowed_tools_explicit, false);
  assert.equal(definition.nodes[1]?.metadata.allowed_tools_explicit, true);

  const proposal = {
    protocol_version: 1 as const,
    proposal_id: "workflow-permission-proposal",
    mission_id: "workflow-permission-mission",
    session_id: session.session_id,
    orchestrator_agent_id: main.agent_id,
    source_message_id: null,
    source_revision: null,
    source_option: null,
    status: "confirmed" as const,
    title: definition.title,
    summary: definition.objective,
    mission_spec_contract: null,
    planner_context: { provider_id: null, model: null, orchestrator_agent_id: main.agent_id, system_prompt_summary: null, fallback_used: false, fallback_reason: null },
    dag_draft: {},
    route_compare: null,
    assignments: [],
    orchestration_decision: null,
    dag_definition: definition,
    compiled_agent_dag_id: null,
    compiled_at: null,
    warnings: [],
    checklist: [],
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    confirmed_at: new Date().toISOString(),
    confirmed_by: "test",
    rejected_at: null,
    rejected_by: null,
    superseded_at: null,
    superseded_by_proposal_id: null,
    supersedes_proposal_id: null,
    metadata: {},
  };
  const dag = compileDagProposalToAgentDag({ workspaceId: "default", proposal, orchestratorBinding: main, createdBy: "test" });
  const inherited = getAgentTask("default", dag.nodes.find((node) => node.name === "Inherit tools")!.task_id)!;
  const denied = getAgentTask("default", dag.nodes.find((node) => node.name === "Deny tools")!.task_id)!;
  assert.deepEqual(inherited.permission_ceiling.allowed_tools, ["workspace_read_text", "workspace_apply_operations"]);
  assert.equal(inherited.permission_ceiling.workspace_write, true);
  assert.deepEqual(denied.permission_ceiling.allowed_tools, []);
  assert.equal(denied.permission_ceiling.workspace_write, false);
  assert.equal(dag.policy.max_concurrency, 4);
});

test("Workflow condition and reducer nodes compile as local control steps without Agent selectors", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const session = createSession({ title: "Control nodes", provider_connection_id: main.provider_connection_id, model: main.model });
  const definition = dagDefinitionFromWorkflowTemplate({
    template: {
      template_id: "control-node-template",
      version: 1,
      name: "Control node workflow",
      status: "published",
      description: "Run condition and combine without delegating them to a model.",
      workspace_scope: "default",
      input_schema: {},
      policy: { max_parallel_nodes: 2, default_timeout_seconds: 300, budget_policy: {}, approval_policy: {} },
      agent_profile_bindings: {},
      nodes: [
        { id: "work", name: "Work", type: "agent_task", agent_profile: "worker-agent", allowed_skills: [], config: { allowed_tools: ["read"], state_output: [{ source_path: "output.approved", target_path: "result.approved", reducer: "replace" }] }, retry_policy: { max_attempts: 1, backoff_seconds: 0 }, timeout_seconds: 300, parallelism: 1, approval_kind: null, human_input_schema: null },
        { id: "check", name: "Approved?", type: "condition", agent_profile: null, allowed_skills: [], config: { condition: { path: "result.approved", operator: "truthy" } }, retry_policy: { max_attempts: 1, backoff_seconds: 0 }, timeout_seconds: 60, parallelism: 1, approval_kind: null, human_input_schema: null },
        { id: "combine", name: "Combine", type: "reducer", agent_profile: null, allowed_skills: [], config: {}, retry_policy: { max_attempts: 1, backoff_seconds: 0 }, timeout_seconds: 60, parallelism: 1, approval_kind: null, human_input_schema: null },
      ],
      edges: [
        { from: "work", to: "check", condition: null, label: null },
        { from: "check", to: "combine", condition: null, label: null },
      ],
      metadata: {},
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      published_at: new Date().toISOString(),
    },
  });
  assert.deepEqual(definition.nodes.map((node) => node.kind), ["agent_task", "condition", "combine"]);
  assert.deepEqual(definition.nodes[0]?.allowed_tools, ["workspace_read_text"]);
  assert.equal(definition.nodes[1]?.agent_selector, null);
  assert.equal(definition.nodes[2]?.agent_selector, null);
  const proposal = {
    protocol_version: 1 as const,
    proposal_id: "control-node-proposal",
    mission_id: "control-node-mission",
    session_id: session.session_id,
    orchestrator_agent_id: main.agent_id,
    source_message_id: null,
    source_revision: null,
    source_option: null,
    title: definition.title,
    summary: definition.objective,
    status: "confirmed" as const,
    mission_spec_contract: null,
    planner_context: { provider_id: null, model: null, orchestrator_agent_id: main.agent_id, system_prompt_summary: null, fallback_used: false, fallback_reason: null },
    orchestration_decision: null,
    dag_definition: definition,
    dag_draft: {},
    route_compare: null,
    assignments: [],
    compiled_agent_dag_id: null,
    compiled_at: null,
    warnings: [],
    checklist: [],
    metadata: { inputs: { incident: { severity: "SEV-1", environment: "synthetic" } } },
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    confirmed_at: new Date().toISOString(),
    confirmed_by: "test",
    rejected_at: null,
    rejected_by: null,
    superseded_at: null,
    superseded_by_proposal_id: null,
    supersedes_proposal_id: null,
  };
  const dag = compileDagProposalToAgentDag({ workspaceId: "default", proposal, orchestratorBinding: main, createdBy: "test" });
  const executableTask = getAgentTask("default", dag.nodes.find((node) => node.kind === "agent_task")!.task_id)!;
  assert.deepEqual(executableTask.context.mission_inputs, { incident: { severity: "SEV-1", environment: "synthetic" } });
  let modelCalls = 0;
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    modelCalls += 1;
    const prompt = String(input.content || "");
    assert.match(prompt, /Mission inputs \(authoritative user-supplied workflow inputs\)/);
    assert.match(prompt, /SEV-1/);
    const child = getSession(input.sessionId)!;
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: '{"approved":true}' } }) };
  } });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "completed");
  assert.equal(modelCalls, 1);
  const completed = getAgentDag("default", dag.dag_id)!;
  assert.equal(completed.nodes.find((node) => node.kind === "condition")?.status, "completed");
  assert.equal(completed.nodes.find((node) => node.kind === "combine")?.status, "completed");
  assert.equal(completed.budget_usage.agent_runs, 1);
});

test("auto-planned node contracts execute without phantom state inputs or attachment requirements", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const session = createSession({ title: "Auto contract execution", provider_connection_id: main.provider_connection_id, model: main.model });
  const definition = dagDefinitionFromPlannerDraft({
    plannerDraft: {
      draft_template: {
        nodes: [
          { id: "architecture", name: "Architecture", type: "agent_task", config: {}, retry_policy: { max_attempts: 1, backoff_seconds: 0 }, timeout_seconds: 300 },
          { id: "end", name: "End", type: "end", config: {}, retry_policy: { max_attempts: 1, backoff_seconds: 0 }, timeout_seconds: 60 },
        ],
        edges: [{ from: "architecture", to: "end" }],
      },
    },
    assignments: [{
      node_id: "architecture",
      node_name: "Architecture",
      agent_id: "worker-agent",
      provider: null,
      model: null,
      allowed_tools: ["workspace_read_text"],
      allowed_skills: [],
      input_context: null,
      output_contract: null,
      metadata: { required_role: "architecture" },
    }],
    missionSpec: null,
    sourceKind: "model",
    title: "Auto architecture plan",
    objective: "Design and verify the system architecture before implementation.",
  });
  const architecture = definition.nodes[0]!;
  assert.deepEqual(architecture.input_contract.required, []);
  assert.equal("expected_artifacts" in architecture.output_contract, false);
  assert.deepEqual(architecture.output_contract.deliverable_labels, [
    "architecture-architecture-decision",
    "architecture-component-contracts",
    "architecture-risk-register",
  ]);

  const proposal = {
    protocol_version: 1 as const,
    proposal_id: "auto-contract-proposal",
    mission_id: "auto-contract-mission",
    session_id: session.session_id,
    orchestrator_agent_id: main.agent_id,
    source_message_id: null,
    source_revision: null,
    source_option: null,
    status: "confirmed" as const,
    title: definition.title,
    summary: definition.objective,
    mission_spec_contract: null,
    planner_context: { provider_id: null, model: null, orchestrator_agent_id: main.agent_id, system_prompt_summary: null, fallback_used: false, fallback_reason: null },
    dag_draft: {},
    route_compare: null,
    assignments: [],
    orchestration_decision: null,
    dag_definition: definition,
    compiled_agent_dag_id: null,
    compiled_at: null,
    warnings: [],
    checklist: [],
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    confirmed_at: new Date().toISOString(),
    confirmed_by: "test",
    rejected_at: null,
    rejected_by: null,
    superseded_at: null,
    superseded_by_proposal_id: null,
    supersedes_proposal_id: null,
    metadata: { inputs: { goal: "Design the system" } },
  };
  const dag = compileDagProposalToAgentDag({ workspaceId: "default", proposal, orchestratorBinding: main, createdBy: "test" });
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    const child = getSession(input.sessionId)!;
    return {
      session: child,
      assistantMessage: createSessionMessage({
        session_id: child.session_id,
        role: "orchestrator",
        kind: "text",
        content: { text: JSON.stringify({ summary: "Architecture completed and verified.", deliverables: architecture.output_contract.deliverable_labels, evidence: [] }) },
      }),
    };
  } });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "completed");
  assert.equal(listAgentResults(dag.nodes[0]!.task_id).at(-1)?.verification.status, "verified");
});

test("Agent DAG Loop materializes bounded downstream tasks and honors loop concurrency", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const session = createSession({ title: "Fanout DAG", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({
    workspaceId: "default",
    sessionId: session.session_id,
    idempotencyKey: "fanout-dag",
    title: "Fanout DAG",
    objective: "Process every item",
    orchestratorBinding: main,
    initialState: { items: [{ id: "a" }, { id: "b" }, { id: "c" }] },
    policy: { max_concurrency: 3, max_total_agent_runs: 8 },
    createdBy: "test",
  });
  const loop = addAgentDagTask({ dag, name: "Loop", objective: "Fan out items", binding: main, role: "orchestrator", kind: "fanout", idempotencyKey: "fanout-loop" });
  loop.node.metadata = { workflow_config: { loop: { items_path: "items", item_key: "work_item", index_key: "work_index", max_iterations: 4, concurrency: 1 } }, definition_node_id: "loop" };
  const branch = addAgentDagTask({ dag, name: "Process item", objective: "Process one item", binding: worker, dependsOn: [loop.node.node_id], idempotencyKey: "fanout-worker" });
  const combine = addAgentDagTask({ dag, name: "Combine", objective: "Combine every result", binding: main, role: "orchestrator", kind: "combine", dependsOn: [branch.node.node_id], idempotencyKey: "fanout-combine" });
  dag.edges = [{
    edge_id: "fanout-branch-combine",
    from_node_id: branch.node.node_id,
    from_port: "success",
    to_node_id: combine.node.node_id,
    to_port: "input",
    condition: null,
    label: null,
    priority: 0,
    metadata: {},
  }];
  saveAgentDag(dag);
  let active = 0;
  let peakActive = 0;
  const seenItems: string[] = [];
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    active += 1;
    peakActive = Math.max(peakActive, active);
    const child = getSession(input.sessionId)!;
    const task = getAgentTask("default", String(child.metadata.agent_task_id || ""))!;
    seenItems.push(String((task.context.fanout_item as { id?: string })?.id || ""));
    await new Promise((resolve) => setTimeout(resolve, 10));
    active -= 1;
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: '{"processed":true}' } }) };
  } });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "completed");
  const completed = getAgentDag("default", dag.dag_id)!;
  const branches = completed.nodes.filter((node) => (node.metadata.dynamic_fanout as { source_node_id?: string } | undefined)?.source_node_id === loop.node.node_id);
  assert.equal(branches.length, 3);
  assert.equal(branches.every((node) => node.status === "completed"), true);
  assert.equal(completed.nodes.find((node) => node.node_id === combine.node.node_id)?.depends_on.length, 3);
  assert.deepEqual(seenItems.sort(), ["a", "b", "c"]);
  assert.equal(peakActive, 1);
  assert.equal(completed.budget_usage.agent_runs, 3);
  assert.equal(listAgentMessages("default", dag.dag_id).filter((message) => message.message_type === "task.request").length, 5);
  assert.equal(
    listAgentDagEvents({ workspaceId: "default", dagId: dag.dag_id }).some((event) =>
      event.type === "route.degraded" && event.node_id === combine.node.node_id
    ),
    true,
  );
});

test("Agent DAG Loop skips its branch for zero items and reconnects the downstream join", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const session = createSession({ title: "Empty fanout", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "empty-fanout", title: "Empty fanout", objective: "Skip empty work", orchestratorBinding: main, initialState: { items: [] }, createdBy: "test" });
  const loop = addAgentDagTask({ dag, name: "Loop", objective: "Fan out items", binding: main, role: "orchestrator", kind: "fanout", idempotencyKey: "empty-loop" });
  loop.node.metadata = { workflow_config: { loop: { items_path: "items", max_iterations: 4, concurrency: 2 } } };
  const branch = addAgentDagTask({ dag, name: "Process item", objective: "Must not run", binding: worker, dependsOn: [loop.node.node_id], idempotencyKey: "empty-worker" });
  const combine = addAgentDagTask({ dag, name: "Combine", objective: "Finish empty work", binding: main, role: "orchestrator", kind: "combine", dependsOn: [branch.node.node_id], idempotencyKey: "empty-combine" });
  saveAgentDag(dag);
  let modelCalls = 0;
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    modelCalls += 1;
    const child = getSession(input.sessionId)!;
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: "unexpected" } }) };
  } });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "completed");
  const completed = getAgentDag("default", dag.dag_id)!;
  assert.equal(modelCalls, 0);
  assert.equal(completed.nodes.find((node) => node.node_id === branch.node.node_id)?.status, "skipped");
  assert.deepEqual(completed.nodes.find((node) => node.node_id === combine.node.node_id)?.depends_on, [loop.node.node_id]);
  assert.equal(completed.nodes.find((node) => node.node_id === combine.node.node_id)?.status, "completed");
});

test("Agent DAG Loop rejects cardinality overflow before invoking a model", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const session = createSession({ title: "Fanout overflow", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "fanout-overflow", title: "Fanout overflow", objective: "Reject excess work", orchestratorBinding: main, initialState: { items: [1, 2, 3] }, createdBy: "test" });
  const loop = addAgentDagTask({ dag, name: "Loop", objective: "Fan out items", binding: main, role: "orchestrator", kind: "fanout", idempotencyKey: "overflow-loop" });
  loop.node.metadata = { workflow_config: { loop: { items_path: "items", max_iterations: 2, concurrency: 1 } } };
  addAgentDagTask({ dag, name: "Process item", objective: "Must not run", binding: worker, dependsOn: [loop.node.node_id], idempotencyKey: "overflow-worker" });
  saveAgentDag(dag);
  let modelCalls = 0;
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    modelCalls += 1;
    const child = getSession(input.sessionId)!;
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: "unexpected" } }) };
  } });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "failed");
  assert.equal(modelCalls, 0);
  assert.equal(getAgentDag("default", dag.dag_id)?.nodes.find((node) => node.node_id === loop.node.node_id)?.metadata.error_code, "agent_dag_fanout_limit_exceeded");
  assert.equal(listAgentMessages("default", dag.dag_id).some((message) => message.payload.error_code === "agent_dag_fanout_limit_exceeded"), true);
});

test("a false Condition without a matching outgoing route fails without dispatching its fanout", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const session = createSession({ title: "False condition", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({
    workspaceId: "default",
    sessionId: session.session_id,
    idempotencyKey: "false-condition-fanout",
    title: "False condition fanout",
    objective: "Do not run a fanout after a false condition",
    orchestratorBinding: main,
    initialState: { payload: { status: "waiting" } },
    createdBy: "test",
  });
  const condition = addAgentDagTask({
    dag,
    name: "Ready?",
    objective: "Check confirmation state",
    binding: main,
    role: "orchestrator",
    kind: "condition",
    condition: { path: "payload.status", operator: "equals", value: "ready" },
    idempotencyKey: "false-condition",
  });
  const fanout = addAgentDagTask({
    dag,
    name: "Fanout",
    objective: "Must not materialize",
    binding: main,
    role: "orchestrator",
    kind: "fanout",
    dependsOn: [condition.node.node_id],
    idempotencyKey: "false-fanout",
  });
  fanout.node.metadata = { workflow_config: { loop: { items_path: "missing.items", max_iterations: 3, concurrency: 1 } } };
  dag.edges = [{
    edge_id: "condition-success-fanout",
    from_node_id: condition.node.node_id,
    from_port: "success",
    to_node_id: fanout.node.node_id,
    to_port: "input",
    condition: null,
    label: null,
    priority: 1,
    metadata: {},
  }];
  saveAgentDag(dag);
  const runner = new AgentDagRunner({ turnHandler: async () => {
    throw new Error("No model turn should run for this control-only DAG.");
  } });
  const outcome = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  // An explicit graph needs a false/else route to finish successfully. An
  // unmatched route is a plan error, not a successful no-op execution.
  assert.equal(outcome.status, "failed");
  const completed = getAgentDag("default", dag.dag_id)!;
  assert.equal(completed.nodes.find((node) => node.node_id === condition.node.node_id)?.status, "completed");
  assert.equal(completed.nodes.find((node) => node.node_id === fanout.node.node_id)?.status, "skipped");
  assert.equal(completed.nodes.find((node) => node.node_id === fanout.node.node_id)?.metadata.skipped_reason, "upstream_route_not_selected");
  assert.equal((completed.state._control as { execution_failure?: { code?: string } }).execution_failure?.code, "agent_dag_route_unmatched");
});

test("expired Agent DAG lease can be taken over after a crashed owner", async () => {
  resetTestRoot();
  const first = acquireAgentDagLease({ workspaceId: "default", dagId: "expired-dag", ownerId: "crashed-owner", ttlMs: 100 });
  assert.ok(first);
  await new Promise((resolve) => setTimeout(resolve, 140));
  const second = acquireAgentDagLease({ workspaceId: "default", dagId: "expired-dag", ownerId: "recovery-owner", ttlMs: 100 });
  assert.ok(second);
  assert.equal(second?.owner_id, "recovery-owner");
});

test("Agent DAG charges actual tool rounds instead of reserving each node maximum", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const session = createSession({ title: "Tool budget", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "tool-budget", title: "Tool budget", objective: "Charge real usage", orchestratorBinding: main, policy: { max_total_tool_rounds: 10 }, createdBy: "test" });
  addAgentDagTask({ dag, name: "Worker", objective: "Use a bounded number of tools", binding: worker, maxToolRounds: 8, idempotencyKey: "tool-budget-worker" });
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    const child = getSession(input.sessionId)!;
    return {
      session: child,
      assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: "Done." } }),
      toolRoundsUsed: 3,
    };
  } });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "completed");
  assert.equal(getAgentDag("default", dag.dag_id)?.budget_usage.tool_rounds, 3);
});

test("Agent DAG enforces the node tool budget without retrying the exhausted AgentRun", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const session = createSession({ title: "Node tool ceiling", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "node-tool-ceiling", title: "Node tool ceiling", objective: "Stop a looping Agent", orchestratorBinding: main, createdBy: "test" });
  const added = addAgentDagTask({ dag, name: "Bounded worker", objective: "Stay within the node budget", binding: worker, maxToolRounds: 4, retryPolicy: { max_attempts: 3, backoff_seconds: 0 }, idempotencyKey: "bounded-worker" });
  let calls = 0;
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    calls += 1;
    assert.equal(input.maxToolRounds, 4);
    assert.equal(input.accumulatedToolRounds, 0);
    const child = getSession(input.sessionId)!;
    return {
      session: child,
      assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: "I need more tool calls." } }),
      toolRoundsUsed: 4,
    };
  } });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "failed");
  assert.equal(calls, 1);
  const runs = listAgentRuns("default").filter((run) => run.workflow_run_id === dag.dag_id && run.node_run_id === added.node.node_id);
  assert.equal(runs.length, 1);
  assert.equal(runs[0]?.error_code, "agent_task_tool_budget_exhausted");
  assert.equal(getAgentDag("default", dag.dag_id)?.budget_usage.tool_rounds, 4);
});

test("Agent DAG accepts a satisfied Provider completion exactly at the node tool ceiling", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const session = createSession({ title: "Completed at tool ceiling", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "completed-at-tool-ceiling", title: "Completed at tool ceiling", objective: "Accept verified final work", orchestratorBinding: main, createdBy: "test" });
  addAgentDagTask({ dag, name: "Bounded worker", objective: "Finish on the final allowed tool round", binding: worker, maxToolRounds: 4, idempotencyKey: "completed-at-tool-ceiling-worker" });
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    const child = getSession(input.sessionId)!;
    return {
      session: child,
      assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: "Completed and verified." } }),
      toolRoundsUsed: 4,
      providerEvidence: {
        response_source: "provider",
        provider: "test",
        model: "orchestration-model",
        usage: { input_tokens: 10, output_tokens: 5 },
        completion_contract: {
          status: "satisfied",
          reason: "The requested outcome is complete.",
          successful_action_ids: [],
          failed_action_ids: [],
        },
      } as never,
    };
  } });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "completed");
  const runs = listAgentRuns("default").filter((run) => run.workflow_run_id === dag.dag_id && run.node_run_id);
  assert.equal(runs.length, 1);
  assert.equal(runs[0]?.status, "completed");
  assert.equal(getAgentDag("default", dag.dag_id)?.budget_usage.tool_rounds, 4);
});

test("Agent DAG Runner evaluates conditions, joins branches, and reduces structured output into durable state", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const session = createSession({ title: "Stateful DAG", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "stateful-dag", title: "Stateful DAG", objective: "Route structured work", orchestratorBinding: main, initialState: { request: { mode: "publish" } }, createdBy: "test" });
  const producer = addAgentDagTask({ dag, name: "Produce route", objective: "Return route JSON", binding: worker, expectedOutput: { route: "string", items: "array" }, stateOutput: [{ source_path: "output.route", target_path: "route", reducer: "replace" }, { source_path: "output.items", target_path: "items", reducer: "append" }], idempotencyKey: "state-producer" });
  const publish = addAgentDagTask({ dag, name: "Publish", objective: "Publish selected work", binding: worker, dependsOn: [producer.node.node_id], condition: { path: "route", operator: "equals", value: "publish" }, stateInput: { route: "route" }, idempotencyKey: "publish-branch" });
  const archive = addAgentDagTask({ dag, name: "Archive", objective: "Archive selected work", binding: worker, dependsOn: [producer.node.node_id], condition: { path: "route", operator: "equals", value: "archive" }, idempotencyKey: "archive-branch" });
  addAgentDagTask({ dag, name: "Finalize", objective: "Finalize either branch", binding: worker, dependsOn: [publish.node.node_id, archive.node.node_id], joinPolicy: "any", idempotencyKey: "state-finalize" });
  const allBranches = addAgentDagTask({ dag, name: "Finalize all branches", objective: "Do not run when one branch is skipped", binding: worker, dependsOn: [publish.node.node_id, archive.node.node_id], joinPolicy: "all", idempotencyKey: "state-finalize-all" });
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    const child = getSession(input.sessionId)!;
    const taskId = String(child.metadata.agent_task_id || "");
    const text = taskId === producer.task.task_id ? '{"route":"publish","items":["report"]}' : taskId === publish.task.task_id ? '{"published":true}' : '{"finalized":true}';
    const assistantMessage = createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text } });
    return { session: child, assistantMessage };
  } });
  const outcome = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(outcome.status, "completed");
  const completed = getAgentDag("default", dag.dag_id)!;
  assert.equal(completed.state.route, "publish");
  assert.deepEqual(completed.state.items, ["report"]);
  assert.equal(completed.nodes.find((node) => node.node_id === archive.node.node_id)?.status, "skipped");
  assert.equal(completed.nodes.find((node) => node.node_id === publish.node.node_id)?.status, "completed");
  assert.equal(completed.nodes.find((node) => node.node_id === allBranches.node.node_id)?.status, "skipped");
  assert.equal(completed.nodes.find((node) => node.node_id === allBranches.node.node_id)?.metadata.skipped_reason, "dependency_not_satisfied");
  assert.ok(completed.state_revision >= 3);
});

test("Agent DAG aggregation consumes upstream Web evidence without requiring Web tools on the join node", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const session = createSession({ title: "Evidence aggregation", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "evidence-aggregation", title: "Evidence aggregation", objective: "Combine the completed research", orchestratorBinding: main, createdBy: "test" });
  const research = addAgentDagTask({ dag, name: "Research", objective: "Research the source material", binding: worker, allowedTools: ["workspace_read_text", "web_search"], idempotencyKey: "evidence-aggregation-research" });
  const summary = addAgentDagTask({ dag, name: "Summary", objective: "Combine the completed research", binding: worker, allowedTools: ["workspace_read_text"], dependsOn: [research.node.node_id], joinPolicy: "all", idempotencyKey: "evidence-aggregation-summary" });
  let summaryTools: string[] = [];
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    const child = getSession(input.sessionId)!;
    const taskId = String(child.metadata.agent_task_id || "");
    if (taskId === research.task.task_id) {
      const action = createConversationAction({ workspaceId: "default", sessionId: child.session_id, toolCallId: "upstream-web-search", toolName: "web_search", arguments: { query: "source material" }, riskLevel: "T0", executor: "runtime-worker" });
      completeConversationAction({ action, result: { ok: true, results: [{ title: "Source", url: "https://example.test/source" }] } });
      const fetch = createConversationAction({ workspaceId: "default", sessionId: child.session_id, toolCallId: "upstream-web-fetch", toolName: "web_fetch", arguments: { url: "https://example.test/source" }, riskLevel: "T0", executor: "runtime-worker" });
      completeConversationAction({ action: fetch, result: { ok: true, url: "https://example.test/source", title: "Source", content: "Readable source material with enough factual detail for the downstream aggregation node to cite and summarize. The source includes a publication date, methodology, representative figures, and context that can be checked by the final report." } });
    } else if (taskId === summary.task.task_id) {
      summaryTools = input.allowedToolNames || [];
    }
    return {
      session: child,
      assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: taskId === summary.task.task_id ? "Combined upstream research." : "Research complete." } }),
      providerEvidence: {
        response_source: "provider",
        provider: "test",
        model: "orchestration-model",
        usage: { input_tokens: 1, output_tokens: 1 },
        completion_contract: { status: "satisfied", reason: "complete", successful_action_ids: [], failed_action_ids: [] },
      } as never,
    };
  } });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "completed");
  assert.deepEqual(summaryTools, ["workspace_read_text", "agent_dependency_result_read"]);
  assert.equal(summaryTools.includes("web_search"), false, "aggregation receives pinned upstream evidence through the constrained reader, not ambient Web access");
  assert.equal(getAgentDag("default", dag.dag_id)?.nodes.find((node) => node.node_id === summary.node.node_id)?.status, "completed");
});

test("Agent DAG aggregation still blocks an explicitly live-verified join without Web evidence", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const session = createSession({ title: "Live aggregation gate", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "live-aggregation-gate", title: "Live aggregation gate", objective: "Require explicit live verification", orchestratorBinding: main, createdBy: "test" });
  const research = addAgentDagTask({ dag, name: "Research", objective: "Return prepared findings", binding: worker, idempotencyKey: "live-aggregation-research" });
  const summary = addAgentDagTask({ dag, name: "Live summary", objective: "Combine the findings", binding: worker, allowedTools: ["workspace_read_text"], dependsOn: [research.node.node_id], joinPolicy: "all", idempotencyKey: "live-aggregation-summary" });
  summary.node.metadata = { ...summary.node.metadata, evidence_mode: "live_verified", requires_live_verification: true };
  saveAgentDag(dag);
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    const child = getSession(input.sessionId)!;
    return {
      session: child,
      assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: "Findings prepared." } }),
      providerEvidence: {
        response_source: "provider",
        provider: "test",
        model: "orchestration-model",
        usage: { input_tokens: 1, output_tokens: 1 },
        completion_contract: { status: "satisfied", reason: "complete", successful_action_ids: [], failed_action_ids: [] },
      } as never,
    };
  } });
  const firstOutcome = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.ok(["queued", "waiting_human"].includes(String(firstOutcome.status)));
  if (firstOutcome.status === "queued") {
    const finalOutcome = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
    assert.equal(finalOutcome.status, "waiting_human");
  }
  const completed = getAgentDag("default", dag.dag_id)!;
  assert.ok(["blocked", "queued"].includes(completed.nodes.find((node) => node.node_id === summary.node.node_id)?.status || ""));
  const summaryNode = completed.nodes.find((node) => node.node_id === summary.node.node_id)!;
  assert.ok(summaryNode.status === "blocked" || summaryNode.status === "queued");
});

test("Historical aggregation recovery is dry-run and idempotent", () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const session = createSession({ title: "Legacy aggregation", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "legacy-aggregation", title: "Legacy aggregation", objective: "Recover", orchestratorBinding: main, createdBy: "test" });
  const source = addAgentDagTask({ dag, name: "Research", objective: "Research", binding: worker, idempotencyKey: "legacy-source" });
  const summary = addAgentDagTask({ dag, name: "Summary", objective: "Summarize research", binding: worker, dependsOn: [source.node.node_id], joinPolicy: "all", idempotencyKey: "legacy-summary" });
  const persistedSource = getAgentTask("default", source.task.task_id)!;
  persistedSource.status = "running";
  saveAgentTask(persistedSource);
  summary.task.status = "running";
  saveAgentTask(summary.task);
  source.node.status = "running";
  summary.node.status = "running";
  dag.status = "running";
  saveAgentDag(dag);
  source.node.status = "completed";
  persistedSource.status = "completed";
  saveAgentTask(persistedSource);
  saveAgentResult({ task_id: source.task.task_id, agent_run_id: "run:source", status: "completed", summary: "source", output: {}, artifact_refs: [], verification: { status: "verified", reviewer_agent_run_id: null, evidence: {} }, error_code: null });
  summary.node.status = "blocked";
  summary.task.status = "blocked";
  summary.node.metadata = { ...summary.node.metadata, completion_attempts: 3, completion_no_progress_count: 2, completion_last_progress_key: "stale", completion_contract_issues: ["legacy"], completion_limit_reason: "no_progress" };
  saveAgentTask(summary.task, { recovery: true });
  const run = createAgentRun({ workspaceId: "default", kind: "workflow_node", bindingSnapshot: worker, workflowRunId: dag.dag_id, nodeRunId: summary.node.node_id });
  saveAgentRun(run);
  saveAgentResult({ task_id: summary.task.task_id, agent_run_id: run.agent_run_id, status: "failed", summary: "legacy", output: {}, artifact_refs: [], verification: { status: "rejected", reviewer_agent_run_id: null, evidence: { completion_contract: { issues: ["The task requires web research, but no successful web evidence was recorded."] } } }, error_code: "agent_task_incomplete" });
  dag.status = "failed";
  saveAgentDag(dag);
  const failedDag = getAgentDag("default", dag.dag_id)!;
  const failedSummary = failedDag.nodes.find((node) => node.node_id === summary.node.node_id)!;
  failedSummary.metadata = { ...failedSummary.metadata, requires_live_verification: true };
  saveAgentDag(failedDag, { recovery: true });
  assert.equal(planAggregationFailureRecovery("default").length, 0);
  failedSummary.metadata = { ...failedSummary.metadata, requires_live_verification: false };
  saveAgentDag(failedDag, { recovery: true });
  assert.equal(planAggregationFailureRecovery("default").length, 1);
  assert.equal(repairAggregationFailureDags({ workspaceId: "default", dryRun: true }).length, 1);
  const heldLease = acquireAgentDagLease({ workspaceId: "default", dagId: dag.dag_id, ownerId: "test-held-repair-lease" })!;
  assert.deepEqual(repairAggregationFailureDags({ workspaceId: "default", dryRun: false, actor: "test" }), []);
  assert.equal(getAgentDag("default", dag.dag_id)?.status, "failed");
  releaseAgentDagLease(heldLease);
  const applied = repairAggregationFailureDags({ workspaceId: "default", dryRun: false, actor: "test" });
  assert.equal(applied.length, 1);
  assert.equal(getAgentDag("default", dag.dag_id)?.status, "ready");
  const repaired = getAgentDag("default", dag.dag_id)?.nodes.find((node) => node.node_id === summary.node.node_id)!;
  assert.equal(repaired.status, "queued");
  assert.equal(repaired.metadata.completion_attempts, undefined);
  assert.equal(repaired.metadata.completion_no_progress_count, undefined);
  assert.equal(repaired.metadata.completion_contract_issues, undefined);
  const bindings = repaired.metadata.dependency_result_bindings as Record<string, { result_id?: string }>;
  assert.equal(bindings[source.node.node_id]?.result_id, listAgentResults(source.task.task_id).at(-1)?.result_id);
  assert.equal(repairAggregationFailureDags({ workspaceId: "default" }).length, 0);
});

test("Aggregation dependency bindings do not drift to a later upstream result", () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const session = createSession({ title: "Pinned dependency", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "pinned-dependency", title: "Pinned dependency", objective: "Recover", orchestratorBinding: main, createdBy: "test" });
  const source = addAgentDagTask({ dag, name: "Source", objective: "Research", binding: worker, idempotencyKey: "pinned-source" });
  const summary = addAgentDagTask({ dag, name: "Summary", objective: "Summarize", binding: worker, dependsOn: [source.node.node_id], joinPolicy: "all", idempotencyKey: "pinned-summary" });
  source.node.status = "completed";
  const first = saveAgentResult({ task_id: source.task.task_id, agent_run_id: "run:first", status: "completed", summary: "first", output: { version: 1 }, artifact_refs: [], verification: { status: "verified", reviewer_agent_run_id: null, evidence: {} }, error_code: null, state_revision: 2 });
  saveAgentResult({ task_id: source.task.task_id, agent_run_id: "run:second", status: "completed", summary: "second", output: { version: 2 }, artifact_refs: [], verification: { status: "verified", reviewer_agent_run_id: null, evidence: {} }, error_code: null, state_revision: 3 });
  summary.node.metadata = { ...summary.node.metadata, dependency_result_bindings: { [source.node.node_id]: { result_id: first.result_id, state_revision: 2, generated_at: first.created_at } } };
  const bundle = dependencyResultBundle(dag, summary.node);
  assert.equal(bundle.dependencies[0]?.result?.result_id, first.result_id);
  assert.deepEqual(bundle.dependencies[0]?.result?.typed_output, { version: 1 });
});

test("dependency reader only serves the consumer's immutable pinned result", () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const session = createSession({ title: "Pinned reader", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "pinned-reader", title: "Pinned reader", objective: "Read only the admitted result", orchestratorBinding: main, createdBy: "test" });
  const source = addAgentDagTask({ dag, name: "Source", objective: "Produce result", binding: worker, idempotencyKey: "pinned-reader-source" });
  const consumer = addAgentDagTask({ dag, name: "Consumer", objective: "Read pinned result", binding: worker, dependsOn: [source.node.node_id], joinPolicy: "all", idempotencyKey: "pinned-reader-consumer" });
  const persistedSource = getAgentTask("default", source.task.task_id)!;
  persistedSource.status = "running";
  saveAgentTask(persistedSource);
  source.node.status = "running";
  saveAgentDag(dag);
  persistedSource.status = "completed";
  saveAgentTask(persistedSource);
  source.node.status = "completed";
  const first = saveAgentResult({ task_id: source.task.task_id, agent_run_id: "pinned-reader-first", producer_node_id: source.node.node_id, producer_task_id: source.task.task_id, status: "completed", summary: "first", output: { version: 1 }, artifact_refs: [], verification: { status: "verified", reviewer_agent_run_id: null, evidence: {} }, error_code: null, state_revision: 1 });
  const later = saveAgentResult({ task_id: source.task.task_id, agent_run_id: "pinned-reader-later", producer_node_id: source.node.node_id, producer_task_id: source.task.task_id, status: "completed", summary: "later", output: { version: 2 }, artifact_refs: [], verification: { status: "verified", reviewer_agent_run_id: null, evidence: {} }, error_code: null, state_revision: 2 });
  consumer.node.metadata = {
    ...consumer.node.metadata,
    dependency_result_bindings: {
      [source.node.node_id]: {
        result_id: first.result_id,
        state_revision: first.state_revision ?? null,
        generated_at: first.generated_at,
        producer_node_id: source.node.node_id,
        producer_task_id: source.task.task_id,
        result_digest: dependencyResultDigest(first),
      },
    },
  };
  saveAgentDag(dag, { recovery: true });
  const child = createSession({ title: "Pinned reader child", provider_connection_id: main.provider_connection_id, model: main.model });
  child.metadata = { ...child.metadata, agent_dag_id: dag.dag_id, agent_task_id: consumer.task.task_id };
  saveSession(child);

  assert.throws(
    () => readAgentDependencyResultPage({ session: child, resultId: later.result_id, field: "typed_output", digest: dependencyResultFieldDigest(later.typed_output), page: 1 }),
    (error: unknown) => (error as { code?: string }).code === "agent_dependency_result_binding_mismatch",
  );
  const page = readAgentDependencyResultPage({ session: child, resultId: first.result_id, field: "typed_output", digest: dependencyResultFieldDigest(first.typed_output), page: 1 });
  assert.equal(page.result_id, first.result_id);
  assert.equal(page.content, '{"version":1}');
});

test("Aggregation requires an immutable dependency pin unless an explicit migration mode is set", () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const session = createSession({ title: "Strict dependency pin", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "strict-dependency-pin", title: "Strict dependency pin", objective: "Do not read a moving latest result", orchestratorBinding: main, createdBy: "test" });
  const source = addAgentDagTask({ dag, name: "Source", objective: "Produce result", binding: worker, idempotencyKey: "strict-source" });
  const summary = addAgentDagTask({ dag, name: "Summary", objective: "Consume result", binding: worker, dependsOn: [source.node.node_id], joinPolicy: "all", idempotencyKey: "strict-summary" });
  const result = saveAgentResult({ task_id: source.task.task_id, agent_run_id: "strict-source-run", producer_node_id: source.node.node_id, producer_task_id: source.task.task_id, status: "completed", summary: "first", output: { version: 1 }, artifact_refs: [], verification: { status: "verified", reviewer_agent_run_id: null, evidence: {} }, error_code: null, state_revision: 1 });
  source.node.status = "completed";

  assert.throws(() => dependencyResultBundle(dag, summary.node), { code: "agent_dependency_result_binding_required" });
  summary.node.metadata = { ...summary.node.metadata, dependency_binding_migration_mode: "legacy_latest" };
  assert.equal(dependencyResultBundle(dag, summary.node).dependencies[0]?.result?.result_id, result.result_id);
});

test("Aggregation rejects a pin whose producer payload digest no longer matches", () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const session = createSession({ title: "Tampered dependency pin", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "tampered-dependency-pin", title: "Tampered dependency pin", objective: "Reject a mismatched producer payload", orchestratorBinding: main, createdBy: "test" });
  const source = addAgentDagTask({ dag, name: "Source", objective: "Produce result", binding: worker, idempotencyKey: "tampered-source" });
  const summary = addAgentDagTask({ dag, name: "Summary", objective: "Consume result", binding: worker, dependsOn: [source.node.node_id], joinPolicy: "all", idempotencyKey: "tampered-summary" });
  const result = saveAgentResult({ task_id: source.task.task_id, agent_run_id: "tampered-source-run", producer_node_id: source.node.node_id, producer_task_id: source.task.task_id, status: "completed", summary: "first", output: { version: 1 }, artifact_refs: [], verification: { status: "verified", reviewer_agent_run_id: null, evidence: {} }, error_code: null, state_revision: 1 });
  summary.node.metadata = {
    ...summary.node.metadata,
    dependency_result_bindings: {
      [source.node.node_id]: {
        result_id: result.result_id,
        state_revision: result.state_revision,
        generated_at: result.generated_at,
        producer_node_id: source.node.node_id,
        producer_task_id: source.task.task_id,
        result_digest: "0".repeat(64),
      },
    },
  };
  assert.throws(() => dependencyResultBundle(dag, summary.node), { code: "agent_dependency_result_binding_mismatch" });
});

test("Dependency admission fails closed when a completed node's explicit result pin is unavailable", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const session = createSession({ title: "Missing dependency pin", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "missing-dependency-pin", title: "Missing dependency pin", objective: "Reject stale dependency output", orchestratorBinding: main, createdBy: "test" });
  const source = addAgentDagTask({ dag, name: "Source", objective: "Collect facts", binding: worker, idempotencyKey: "missing-pin-source" });
  const summary = addAgentDagTask({ dag, name: "Summary", objective: "Consume only the pinned result", binding: worker, dependsOn: [source.node.node_id], joinPolicy: "all", idempotencyKey: "missing-pin-summary" });
  source.node.status = "running";
  source.task.status = "running";
  saveAgentTask(source.task);
  saveAgentDag(dag);
  source.node.status = "completed";
  source.node.metadata = { ...source.node.metadata, completed_result_id: "result:missing" };
  source.task.status = "completed";
  saveAgentTask(source.task);
  saveAgentResult({ task_id: source.task.task_id, agent_run_id: "missing-pin-stale-result", producer_node_id: source.node.node_id, producer_task_id: source.task.task_id, status: "completed", summary: "A stale result that must not become control output.", output: { version: "stale" }, artifact_refs: [], verification: { status: "verified", reviewer_agent_run_id: null, evidence: {} }, error_code: null });
  saveAgentDag(dag);
  let calls = 0;
  const runner = new AgentDagRunner({ turnHandler: async () => {
    calls += 1;
    throw new Error("The consumer must not be dispatched without its pinned result.");
  } });
  await assert.rejects(
    () => runner.run({ workspaceId: "default", dagId: dag.dag_id }),
    (error: unknown) => (error as { code?: string }).code === "agent_dependency_result_unavailable",
  );
  assert.equal(calls, 0);
  assert.equal(getAgentDag("default", dag.dag_id)?.nodes.find((node) => node.node_id === summary.node.node_id)?.status, "queued");
});

test("Agent DAG recovers a declared single-field output when model JSON contains unescaped quotes", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const session = createSession({ title: "Lenient output", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "lenient-output", title: "Lenient output", objective: "Recover declared output", orchestratorBinding: main, createdBy: "test" });
  addAgentDagTask({ dag, name: "Worker", objective: "Return one declared field", binding: worker, expectedOutput: { answer: "string" }, stateOutput: [{ source_path: "output.answer", target_path: "answer", reducer: "replace" }], idempotencyKey: "lenient-output-worker" });
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    const child = getSession(input.sessionId)!;
    return {
      session: child,
      assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: '```json\n{"answer":"value with "unescaped" quote"}\n```' } }),
    };
  } });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "completed");
  assert.equal(getAgentDag("default", dag.dag_id)?.state.answer, 'value with "unescaped" quote');
});

test("Agent DAG Human Gate pauses without invoking a model and resumes from a durable decision", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const session = createSession({ title: "Human Gate DAG", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "human-gate-dag", title: "Human Gate DAG", objective: "Wait for approval", orchestratorBinding: main, createdBy: "test" });
  const gateNode = addAgentDagTask({ dag, name: "Approve release", objective: "Approve the release", binding: main, role: "orchestrator", kind: "human_gate", humanGate: { gate_type: "approval", prompt: "Approve release?", input_schema: {}, auto_resume: true }, stateOutput: [{ source_path: "$.human_gate.output", target_path: "$.user_approval", reducer: "replace" }], idempotencyKey: "release-gate" });
  gateNode.node.metadata = { ...gateNode.node.metadata, definition_node_id: "release-gate" };
  saveAgentDag(dag);
  const releaseNode = addAgentDagTask({ dag, name: "Release", objective: "Release after approval", binding: worker, dependsOn: [gateNode.node.node_id], condition: { path: "$.release-gate.approved", operator: "equals", value: true }, idempotencyKey: "release-worker" });
  dag.edges = [{
    edge_id: "gate-release",
    from_node_id: gateNode.node.node_id,
    from_port: "success",
    to_node_id: releaseNode.node.node_id,
    to_port: "input",
    condition: null,
    label: "Approved",
    priority: 0,
    metadata: {},
  }];
  saveAgentDag(dag);
  let modelCalls = 0;
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    modelCalls += 1;
    const child = getSession(input.sessionId)!;
    const assistantMessage = createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: '{"released":true}' } });
    return { session: child, assistantMessage };
  } });
  const waiting = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(waiting.status, "waiting_human");
  assert.equal(modelCalls, 0);
  assert.equal(getAgentDag("default", dag.dag_id)?.nodes.find((node) => node.node_id === releaseNode.node.node_id)?.status, "queued");
  const gate = listAgentDagGates("default", dag.dag_id)[0]!;
  assert.equal(gate.status, "pending");
  resolveAgentDagGate({ workspaceId: "default", gateId: gate.gate_id, approved: true, response: { approved: true, note: "ship it" }, resolvedBy: "test" });
  const resumed = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(resumed.status, "completed");
  assert.equal(modelCalls, 1);
  const approvedBundle = dependencyResultBundle(getAgentDag("default", dag.dag_id)!, releaseNode.node);
  const approvedReceipt = approvedBundle.dependencies.find((item) => item.node_id === gateNode.node.node_id)!;
  assert.equal((approvedReceipt.result?.typed_output as { gate_status?: string })?.gate_status, "approved");
  assert.deepEqual((approvedReceipt.result?.typed_output as { response?: unknown })?.response, { approved: true, note: "ship it" });
  assert.ok(approvedReceipt.result?.evidence_refs.length);
  assert.deepEqual((getAgentDag("default", dag.dag_id)?.state.gates as Record<string, unknown>)[gateNode.node.node_id], { approved: true, note: "ship it" });
  assert.deepEqual(getAgentDag("default", dag.dag_id)?.state["release-gate"], { approved: true, note: "ship it" });
  assert.deepEqual(getAgentDag("default", dag.dag_id)?.state.user_approval, { approved: true, note: "ship it" });
  const gateEvidence = getNodeExecutionEvidenceView({ workspaceId: "default", dagId: dag.dag_id, nodeId: gateNode.node.node_id })!;
  assert.equal(gateEvidence.output.capture_status, "captured");
  assert.deepEqual(gateEvidence.output.inline_value, { approved: true, note: "ship it" });
  assert.equal(listAgentDagEvents({ workspaceId: "default", dagId: dag.dag_id }).filter((event) => event.node_id === gateNode.node.node_id && event.type === "node.completed").length, 1);
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).terminal, true);
  assert.equal(listAgentDagEvents({ workspaceId: "default", dagId: dag.dag_id }).filter((event) => event.node_id === gateNode.node.node_id && event.type === "node.completed").length, 1);
});

test("Combine and Join retain the root run without invoking a Provider", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const session = createSession({ title: "Control lineage", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "control-lineage", title: "Control lineage", objective: "Preserve parent linkage", orchestratorBinding: main, createdBy: "test" });
  const combine = addAgentDagTask({ dag, name: "Combine", objective: "Combine", binding: main, kind: "combine", idempotencyKey: "lineage-combine" });
  const join = addAgentDagTask({ dag, name: "Join", objective: "Join", binding: main, kind: "join", dependsOn: [combine.node.node_id], idempotencyKey: "lineage-join" });
  const calledSessions: string[] = [];
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    calledSessions.push(input.sessionId);
    const child = getSession(input.sessionId)!;
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: "Control steps completed." } }) };
  } });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "completed");
  const runs = listAgentRuns("default").filter((run) => run.workflow_run_id === dag.dag_id);
  const root = runs.find((run) => !run.node_run_id)!;
  assert.ok(root);
  for (const node of [combine.node, join.node]) {
    const run = runs.find((candidate) => candidate.node_run_id === node.node_id)!;
    assert.ok(run);
    assert.equal(run.parent_agent_run_id, root.agent_run_id);
    assert.equal(run.metadata.provider_invocation, false);
    assert.equal(run.status, "completed");
    assert.equal(run.session_id, null);
  }
  assert.ok(calledSessions.every((id) => id === session.session_id), "only final root aggregation may call the Provider");
});

test("Reviewer persists a structured verdict and verifies the reviewed result", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const reviewer = createAgentBindingSnapshot({ agentId: "reviewer-agent" });
  const session = createSession({ title: "Structured review", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "structured-review", title: "Structured review", objective: "Verify output", orchestratorBinding: main, policy: { require_reviewer: true }, createdBy: "test" });
  const work = addAgentDagTask({ dag, name: "Work", objective: "Produce output", binding: worker, idempotencyKey: "structured-work" });
  const combined = addAgentDagTask({ dag, name: "Combine", objective: "Combine output", binding: worker, kind: "combine", dependsOn: [work.node.node_id], idempotencyKey: "structured-combine" });
  const review = addAgentDagTask({ dag, name: "Review", objective: "Review output", binding: reviewer, role: "reviewer", kind: "reviewer", dependsOn: [combined.node.node_id], context: { review_task_id: work.task.task_id }, expectedOutput: { verdict: "string", consolidated_summary: "string" }, stateOutput: [{ source_path: "consolidated_summary", target_path: "review.summary", reducer: "replace" }], idempotencyKey: "structured-reviewer" });
  let reviewPrompt = "";
  let correctionPrompt = "";
  let reviewerCalls = 0;
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    const child = getSession(input.sessionId)!;
    const isReview = child.metadata.agent_task_id === review.task.task_id;
    if (isReview) {
      reviewerCalls += 1;
      if (reviewerCalls === 1) {
        reviewPrompt = String(input.content || "");
        assert.match(reviewPrompt, /consolidated_summary/u);
      } else {
        correctionPrompt = String(input.content || "");
        assert.deepEqual(input.allowedToolNames, []);
      }
    } else {
      const action = createConversationAction({ workspaceId: "default", sessionId: child.session_id, toolCallId: "test-command", toolName: "workspace_run_command", arguments: { command: "node", args: ["tests.js"] }, riskLevel: "T2", executor: "runtime-worker" });
      completeConversationAction({ action, result: { ok: true, command: "node", exit_code: 0, stdout: "PASS contract\nSUMMARY {\"passed\":1,\"failed\":0}\n", stderr: "" } });
    }
    const cleanReview = '{"verdict":"accepted","consolidated_summary":"Verified synthesis","criteria":[{"name":"complete","passed":true,"detail":"All sections present"}],"issues":[],"required_revisions":[]}';
    const text = isReview && reviewerCalls === 1 ? `${cleanReview}\nCreated a one-time scheduled Task to generate an Excel later.` : isReview ? cleanReview : '{"report":"complete"}';
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text } }) };
  } });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "completed");
  assert.equal(reviewerCalls, 2);
  assert.match(correctionPrompt, /raw JSON object/u);
  const reviewResult = listAgentResults(review.task.task_id)[0]!;
  assert.equal((reviewResult.output.review as { verdict?: string }).verdict, "accepted");
  assert.equal(getAgentDag("default", dag.dag_id)?.state.review && (getAgentDag("default", dag.dag_id)?.state.review as { summary?: string }).summary, "Verified synthesis");
  assert.equal(listAgentResults(work.task.task_id)[0]?.verification.status, "verified");
  assert.match(reviewPrompt, /Upstream execution evidence/u);
  assert.match(reviewPrompt, /workspace_run_command/u);
  assert.match(reviewPrompt, /PASS contract/u);
  assert.match(reviewPrompt, /control_plane_verified/u);
  assert.match(reviewPrompt, /evidence_snapshot_revision/u);
  assert.equal(((listAgentResults(work.task.task_id)[0]?.verification.evidence.execution as { action_count?: number })?.action_count), 1);
});

test("Reviewer accepts one fenced JSON object without losing node-specific contract fields", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const reviewer = createAgentBindingSnapshot({ agentId: "reviewer-agent" });
  const session = createSession({ title: "Fenced reviewer result", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "fenced-review", title: "Fenced review", objective: "Preserve the full Reviewer contract", orchestratorBinding: main, policy: { require_reviewer: true }, createdBy: "test" });
  const work = addAgentDagTask({ dag, name: "Work", objective: "Produce evidence", binding: worker, idempotencyKey: "fenced-review-work" });
  const review = addAgentDagTask({
    dag,
    name: "Review",
    objective: "Review evidence",
    binding: reviewer,
    role: "reviewer",
    dependsOn: [work.node.node_id],
    context: { review_task_id: work.task.task_id },
    expectedOutput: { summary: "string" },
    idempotencyKey: "fenced-review-node",
  });
  let reviewerCalls = 0;
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    const child = getSession(input.sessionId)!;
    const isReviewer = child.metadata.agent_task_id === review.task.task_id;
    if (isReviewer) reviewerCalls += 1;
    const text = isReviewer
      ? '```json\n{"verdict":"accepted","summary":"Evidence verified.","criteria":[{"name":"evidence","passed":true,"detail":"present"}],"issues":[],"required_revisions":[]}\n```'
      : '{"summary":"Evidence produced."}';
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text } }) };
  } });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "completed");
  assert.equal(reviewerCalls, 1, "a pure fenced JSON object must not require a lossy repair turn");
  assert.equal(listAgentResults(review.task.task_id)[0]?.output.summary, "Evidence verified.");
});

test("Any blocked Agent can route through an explicit outcome port instead of freezing the DAG", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const session = createSession({ title: "Outcome routing", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "outcome-routing", title: "Outcome routing", objective: "Route a normal Agent decision", orchestratorBinding: main, createdBy: "test" });
  const decision = addAgentDagTask({ dag, name: "Decision", objective: "Choose the next action", binding: worker, expectedOutput: { outcome: "string" }, idempotencyKey: "outcome-decision" });
  const revise = addAgentDagTask({ dag, name: "Escalate", objective: "Resolve the blocked result", binding: worker, dependsOn: [decision.node.node_id], idempotencyKey: "outcome-revise" });
  const publish = addAgentDagTask({ dag, name: "Publish", objective: "Publish the result", binding: worker, dependsOn: [decision.node.node_id], idempotencyKey: "outcome-publish" });
  dag.edges = [
    { edge_id: "decision-revise", from_node_id: decision.node.node_id, from_port: "escalate", to_node_id: revise.node.node_id, to_port: "input", condition: null, label: "Escalate", priority: 0, metadata: {} },
    { edge_id: "decision-publish", from_node_id: decision.node.node_id, from_port: "publish", to_node_id: publish.node.node_id, to_port: "input", condition: null, label: "Publish", priority: 1, metadata: {} },
  ];
  decision.node.status = "blocked";
  decision.task.status = "blocked";
  dag.state = {
    ...dag.state,
    nodes: {
      [decision.node.node_id]: {
        summary: "A specialist decision is required.",
        output: { outcome: "escalate" },
        artifact_refs: [],
      },
    },
  };
  dag.state_revision += 1;
  saveAgentTask(decision.task);
  saveAgentDag(dag);
  let decisionCalls = 0;
  let reviseCalls = 0;
  let publishCalls = 0;
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    const child = getSession(input.sessionId)!;
    const taskId = String(child.metadata.agent_task_id || "");
    if (taskId === decision.task.task_id) decisionCalls += 1;
    if (taskId === revise.task.task_id) reviseCalls += 1;
    if (taskId === publish.task.task_id) publishCalls += 1;
    return {
      session: child,
      assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: '{"summary":"done"}' } }),
    };
  } });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "completed");
  assert.equal(decisionCalls, 0, "the durable blocked Agent must not be executed again");
  assert.equal(reviseCalls, 1);
  assert.equal(publishCalls, 0);
  assert.equal(getAgentDag("default", dag.dag_id)?.nodes.find((node) => node.node_id === decision.node.node_id)?.metadata.block_routed, true);
  assert.equal(getAgentDag("default", dag.dag_id)?.nodes.find((node) => node.node_id === publish.node.node_id)?.status, "skipped");
});

test("Main Agent exposes only canonical Proposal and delegation tools", async () => {
  resetTestRoot();
  configureAgents();
  const session = createSession({ title: "Main Agent tools", provider_connection_id: "orchestration-provider", model: "orchestration-model" });
  configureAgentDagExecutionHandler(async ({ dagId }) => ({ ok: true, dag_id: dagId, queued: true }));
  try {
    const definitions = getConversationToolDefinitions();
    assert.equal(definitions.some((tool) => tool.name === "dag_create"), false);
    assert.equal(definitions.some((tool) => tool.name === "dag_add_task"), false);
    assert.equal(definitions.some((tool) => tool.name === "workflow_recommend"), true);
    assert.equal(definitions.some((tool) => tool.name === "dag_propose"), true);
    const dagPropose = definitions.find((tool) => tool.name === "dag_propose");
    const nodeProperties = (((dagPropose?.input_schema as { properties?: { nodes?: { items?: { properties?: Record<string, unknown> } } } } | undefined)?.properties?.nodes)?.items?.properties || {});
    assert.equal(typeof nodeProperties.model, "object");
    const retired = await executeConversationTool({ session, call: { id: "dag-create", name: "dag_create", arguments: { title: "Tool DAG", objective: "Build durable result", idempotency_key: "tool-dag" } } });
    assert.equal(retired.is_error, true);
    assert.equal(retired.content.code, "dag_incremental_tools_retired");
    const catalog = await executeConversationTool({ session, call: { id: "agent-list", name: "agent_list", arguments: {} } });
    assert.equal(catalog.is_error, false, JSON.stringify(catalog.content));
    assert.equal((catalog.content.agents as unknown[]).length >= 3, true);
    assert.equal((catalog.content.agents as Array<Record<string, unknown>>).every((agent) => "model" in agent && "provider_connection_id" in agent), true);
    assert.equal(getConversationToolDefinitions().some((tool) => tool.name === "delegate_task"), true);
    assert.equal(getConversationToolDefinitions().some((tool) => tool.name === "delegate_batch"), true);
  } finally {
    configureAgentDagExecutionHandler(null);
  }
});

test("agent_provision pins a task Agent to the requested verified Provider/model and clips capabilities to the Main Agent", async () => {
  resetTestRoot();
  configureAgents();
  const childProvider = upsertProviderConnection({
    connection_id: "provision-deepseek-provider",
    name: "Provision DeepSeek",
    agent_runtime: "glm",
    provider: "deepseek",
    protocol: "openai-compatible",
    base_url: "https://deepseek.example",
    models: ["deepseek-flash"],
    default_model: "deepseek-flash",
    api_key: "provision-secret",
    credential_source: "managed",
    credential_env: "GLM_API_KEY",
    status: "active",
    metadata: {},
  });
  recordProviderConnectionVerification(childProvider.connection_id, {
    status: "verified",
    tested_at: new Date().toISOString(),
    detail: "deterministic provision fixture",
    duration_ms: 1,
    model: "deepseek-flash",
  });
  const session = authorizeDagSession(createSession({
    title: "Provision a DeepSeek worker",
    provider_connection_id: "orchestration-provider",
    model: "orchestration-model",
    agent_id: "default-agent",
  }), "Create a DAG Workflow with a DeepSeek worker.");
  const provisioned = await executeConversationTool({
    session,
    call: {
      id: "provision-deepseek",
      name: "agent_provision",
      arguments: {
        name: "DeepSeek input worker",
        objective: "Read the supplied input and return a concise note.",
        provider_connection_id: childProvider.connection_id,
        model: "deepseek-flash",
        capabilities: { tools: ["workspace_read_text"] },
        idempotency_key: "deepseek-research-worker",
      },
    },
  });
  assert.equal(provisioned.is_error, false, JSON.stringify(provisioned.content));
  assert.equal(provisioned.content.ok, true);
  assert.equal(provisioned.content.created, true);
  assert.equal(provisioned.content.task_scoped, true);
  assert.equal(provisioned.content.provider_connection_id, childProvider.connection_id);
  assert.equal(provisioned.content.model, "deepseek-flash");
  assert.deepEqual(provisioned.content.capabilities, { tools: ["workspace_read_text"], skills: [] });

  const agentId = String(provisioned.content.agent_id);
  const listed = await executeConversationTool({ session, call: { id: "provision-agent-list", name: "agent_list", arguments: {} } });
  assert.equal(listed.is_error, false, JSON.stringify(listed.content));
  assert.equal((listed.content.agents as Array<{ agent_id: string }>).some((agent) => agent.agent_id === agentId), true);

  const proposalResult = await executeConversationTool({
    session,
    call: {
      id: "provisioned-agent-dag-proposal",
      name: "dag_propose",
      arguments: {
        title: "DeepSeek input DAG",
        objective: "Create a DAG Workflow with the provisioned DeepSeek worker for the supplied input.",
        idempotency_key: "provisioned-agent-dag",
        nodes: [{ node_id: "input", name: "Read input", kind: "agent_task", objective: "Read the supplied input and return a concise note.", agent_id: agentId, role: "worker", depends_on: [] }],
      },
    },
  });
  assert.equal(proposalResult.is_error, false, JSON.stringify(proposalResult.content));
  const proposalId = String((proposalResult.content.proposal as { proposal_id?: string }).proposal_id || "");
  const proposalRecord = getDagProposal(session.session_id, proposalId)!;
  const orchestratorBinding = createAgentBindingSnapshot({ agentId: "default-agent" });
  const compiled = compileDagProposalToAgentDag({ workspaceId: "default", proposal: proposalRecord, orchestratorBinding, createdBy: "test" });
  const inputTask = getAgentTask("default", compiled.nodes.find((node) => node.definition_node_id === "input")!.task_id)!;
  assert.equal(inputTask.binding_snapshot.agent_id, agentId);
  assert.equal(inputTask.binding_snapshot.agent_version, provisioned.content.agent_version);
  assert.equal(inputTask.binding_snapshot.provider_connection_id, childProvider.connection_id);
  assert.equal(inputTask.binding_snapshot.model, "deepseek-flash");
  assert.deepEqual(inputTask.binding_snapshot.tool_policy.allowed_tools, ["workspace_read_text"]);

  const forbidden = await executeConversationTool({
    session,
    call: {
      id: "provision-forbidden-capability",
      name: "agent_provision",
      arguments: {
        name: "Escalating worker",
        objective: "Try to escape the parent capability ceiling.",
        provider_connection_id: childProvider.connection_id,
        model: "deepseek-flash",
        capabilities: { tools: ["workspace_run_command"] },
        idempotency_key: "forbidden-capability-worker",
      },
    },
  });
  assert.equal(forbidden.is_error, true, JSON.stringify(forbidden.content));
  assert.equal(forbidden.content.code, "agent_capability_gap");
});

test("agent_provision retries idempotently and rejects changed inputs for the same key", async () => {
  resetTestRoot();
  configureAgents();
  const childProvider = upsertProviderConnection({
    connection_id: "provision-terra-provider",
    name: "Provision Terra",
    agent_runtime: "glm",
    provider: "fixture",
    protocol: "openai-compatible",
    base_url: "https://terra.example",
    models: ["gpt-5.6-terra", "gpt-5.6-sol"],
    default_model: "gpt-5.6-terra",
    api_key: "provision-terra-secret",
    credential_source: "managed",
    credential_env: "GLM_API_KEY",
    status: "active",
    metadata: {},
  });
  for (const model of ["gpt-5.6-terra", "gpt-5.6-sol"]) {
    recordProviderConnectionVerification(childProvider.connection_id, {
      status: "verified",
      tested_at: new Date().toISOString(),
      detail: "deterministic provision fixture",
      duration_ms: 1,
      model,
    });
  }
  const session = createSession({ title: "Idempotent provision", provider_connection_id: "orchestration-provider", model: "orchestration-model", agent_id: "default-agent" });
  const args = {
    name: "Terra worker",
    objective: "Produce a bounded comparison.",
    provider_connection_id: childProvider.connection_id,
    model: "gpt-5.6-terra",
    idempotency_key: "terra-worker-v1",
  };
  const first = await executeConversationTool({ session, call: { id: "provision-first", name: "agent_provision", arguments: args } });
  assert.equal(first.is_error, false, JSON.stringify(first.content));
  assert.equal(first.content.created, true);
  const second = await executeConversationTool({ session, call: { id: "provision-replay", name: "agent_provision", arguments: args } });
  assert.equal(second.is_error, false, JSON.stringify(second.content));
  assert.equal(second.content.created, false);
  assert.equal(second.content.agent_id, first.content.agent_id);
  assert.equal(second.content.agent_version, first.content.agent_version);
  const conflict = await executeConversationTool({
    session,
    call: {
      id: "provision-conflict",
      name: "agent_provision",
      arguments: { ...args, model: "gpt-5.6-sol" },
    },
  });
  assert.equal(conflict.is_error, true, JSON.stringify(conflict.content));
  assert.equal(conflict.content.code, "agent_provision_idempotency_conflict");
});

test("agent_provision fails closed for unverified and cross-workspace Provider Connections", async () => {
  resetTestRoot();
  configureAgents();
  const unverified = upsertProviderConnection({
    connection_id: "provision-unverified",
    name: "Unverified Provider",
    agent_runtime: "glm",
    provider: "fixture",
    protocol: "openai-compatible",
    base_url: "https://unverified.example",
    models: ["unverified-model"],
    default_model: "unverified-model",
    api_key: "unverified-secret",
    credential_source: "managed",
    credential_env: "GLM_API_KEY",
    status: "active",
    metadata: {},
  });
  const session = createSession({ title: "Provider guard", provider_connection_id: "orchestration-provider", model: "orchestration-model", agent_id: "default-agent" });
  const unverifiedResult = await executeConversationTool({
    session,
    call: {
      id: "provision-unverified-call",
      name: "agent_provision",
      arguments: { name: "Unverified worker", objective: "Should fail", provider_connection_id: unverified.connection_id, model: "unverified-model", idempotency_key: "unverified-worker" },
    },
  });
  assert.equal(unverifiedResult.is_error, true, JSON.stringify(unverifiedResult.content));
  assert.equal(unverifiedResult.content.code, "agent_provider_model_unverified");

  const foreign = runWithSystemWorkspaceContext("foreign-provision-workspace", () => upsertProviderConnection({
    connection_id: "provision-foreign",
    name: "Foreign Provider",
    agent_runtime: "glm",
    provider: "fixture",
    protocol: "openai-compatible",
    base_url: "https://foreign.example",
    models: ["foreign-model"],
    default_model: "foreign-model",
    api_key: "foreign-secret",
    credential_source: "managed",
    credential_env: "GLM_API_KEY",
    status: "active",
    metadata: {},
  }));
  runWithSystemWorkspaceContext("foreign-provision-workspace", () => recordProviderConnectionVerification(foreign.connection_id, {
    status: "verified",
    tested_at: new Date().toISOString(),
    detail: "foreign fixture",
    duration_ms: 1,
    model: "foreign-model",
  }));
  const foreignResult = await executeConversationTool({
    session,
    call: {
      id: "provision-foreign-call",
      name: "agent_provision",
      arguments: { name: "Foreign worker", objective: "Should fail", provider_connection_id: foreign.connection_id, model: "foreign-model", idempotency_key: "foreign-worker" },
    },
  });
  assert.equal(foreignResult.is_error, true, JSON.stringify(foreignResult.content));
  assert.equal(foreignResult.content.code, "agent_provider_unavailable");
});

test("task-scoped provisioned Agents are visible only to their owner Task and cannot be assigned by another Task", async () => {
  resetTestRoot();
  configureAgents();
  const childProvider = upsertProviderConnection({
    connection_id: "provision-scope-provider",
    name: "Provision Scope Provider",
    agent_runtime: "glm",
    provider: "fixture",
    protocol: "openai-compatible",
    base_url: "https://scope.example",
    models: ["scope-model"],
    default_model: "scope-model",
    api_key: "scope-secret",
    credential_source: "managed",
    credential_env: "GLM_API_KEY",
    status: "active",
    metadata: {},
  });
  recordProviderConnectionVerification(childProvider.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "scope fixture", duration_ms: 1, model: "scope-model" });
  const owner = authorizeDagSession(createSession({ title: "Owner Task", provider_connection_id: "orchestration-provider", model: "orchestration-model", agent_id: "default-agent" }), "Create a DAG Workflow for the owner Task.");
  const provisioned = await executeConversationTool({ session: owner, call: { id: "provision-scope", name: "agent_provision", arguments: { name: "Scoped worker", objective: "Work only for the owner Task.", provider_connection_id: childProvider.connection_id, model: "scope-model", idempotency_key: "scoped-worker" } } });
  assert.equal(provisioned.is_error, false, JSON.stringify(provisioned.content));
  const agentId = String(provisioned.content.agent_id);

  const other = authorizeDagSession(createSession({ title: "Other Task", provider_connection_id: "orchestration-provider", model: "orchestration-model", agent_id: "default-agent" }), "Create a DAG Workflow for a different Task.");
  const listed = await executeConversationTool({ session: other, call: { id: "other-agent-list", name: "agent_list", arguments: {} } });
  assert.equal(listed.is_error, false, JSON.stringify(listed.content));
  assert.equal((listed.content.agents as Array<{ agent_id: string }>).some((agent) => agent.agent_id === agentId), false);
  const proposal = await executeConversationTool({
    session: other,
    call: {
      id: "other-task-proposal",
      name: "dag_propose",
      arguments: {
        title: "Illegal scoped assignment",
        objective: "Create a DAG Workflow using the other Task's Agent.",
        idempotency_key: "illegal-scoped-assignment",
        nodes: [{ node_id: "worker", name: "Worker", kind: "agent_task", objective: "Do bounded work.", agent_id: agentId, role: "worker", depends_on: [] }],
      },
    },
  });
  assert.equal(proposal.is_error, true, JSON.stringify(proposal.content));
  assert.equal(proposal.content.code, "proposal_agent_task_scope_mismatch");
});

test("delegate_batch creates one parallel DAG with an all-join synthesis node", async () => {
  resetTestRoot();
  configureAgents(true);
  const session = createSession({
    title: "Batch delegation",
    provider_connection_id: "orchestration-provider",
    model: "orchestration-model",
    agent_id: "default-agent",
  });
  session.current_goal = "Gather focused specialist notes and return one consolidated answer.";
  saveSession(session);
  const startedDagIds: string[] = [];
  configureAgentDagExecutionHandler(async ({ dagId }) => {
    startedDagIds.push(dagId);
    return { ok: true, dag_id: dagId, queued: true };
  });
  configureSubagentProvider(new AgentDagSubagentProvider({
    run: async ({ dagId }) => ({ ok: true, dag_id: dagId }),
    pause: (input) => pauseAgentDag(input.workspaceId, input.dagId, input.reason),
    resume: (input) => resumeAgentDag(input.workspaceId, input.dagId, input.reason),
    cancel: (input) => cancelAgentDag(input.workspaceId, input.dagId, input.reason),
  }));
  try {
    const delegated = await executeConversationTool({
      session,
      call: {
        id: "batch-delegation",
        name: "delegate_batch",
        arguments: {
          name: "Parallel research",
          objective: "Collect two independent research perspectives and synthesize the result.",
          idempotency_key: "parallel-research",
          tasks: [
            { name: "Domestic apps", objective: "Research domestic products.", agent_id: "worker-agent" },
            { name: "International apps", objective: "Research international products.", agent_id: "worker-agent" },
          ],
          synthesis: {
            name: "Comparison report",
            objective: "Compare every upstream result and return one consolidated report.",
            agent_id: "worker-agent",
          },
        },
      },
    });
    assert.equal(delegated.is_error, false, JSON.stringify(delegated.content));
    const dagId = String(delegated.content.dag_id);
    const dag = getAgentDag("default", dagId)!;
    assert.equal(listAgentDags("default").filter((item) => item.session_id === session.session_id).length, 1);
    assert.deepEqual(startedDagIds, [dagId]);
    assert.equal(dag.nodes.length, 3);
    const roots = dag.nodes.filter((node) => node.depends_on.length === 0);
    const synthesis = dag.nodes.find((node) => node.depends_on.length === 2)!;
    assert.equal(roots.length, 2);
    assert.equal(synthesis.kind, "agent_task");
    assert.equal(synthesis.join_policy, "all");
    assert.deepEqual(new Set(synthesis.depends_on), new Set(roots.map((node) => node.node_id)));
    assert.deepEqual(delegated.content.task_ids, roots.map((node) => node.task_id));
    assert.equal(delegated.content.synthesis_task_id, synthesis.task_id);
  } finally {
    configureSubagentProvider(null);
    configureAgentDagExecutionHandler(null);
  }
});

test("four-city delegation creates durable DAG and AgentRun handles when the selected model is verified", async () => {
  resetTestRoot();
  configureAgents(true);
  const connection = upsertProviderConnection({ connection_id: "city-salary-provider", name: "City salary research", agent_runtime: "glm", provider: "glm", protocol: "openai-compatible", base_url: "https://city-salary.example", models: ["deepseek-v4-flash"], default_model: "deepseek-v4-flash", api_key: "city-salary-secret", credential_source: "managed", credential_env: "GLM_API_KEY", status: "active", metadata: {} });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "deepseek fixture", duration_ms: 1, model: "deepseek-v4-flash" });
  for (const [agentId, role] of [["r16-architect-sol", "specialist"], ["city-summary-orchestrator", "orchestrator"]] as const) {
    upsertAgentDefinition({ agentId, name: agentId, createdBy: "test", version: { role, model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "deepseek-v4-flash", allow_runtime_override: false }, tool_policy: { allowed_tools: ["web_search", "web_fetch"], denied_tools: [], max_tool_rounds: 8 }, workspace_policy: { read: true, write: false, allowed_project_ids: [] } } });
  }
  const session = createSession({ title: "四城市年薪调研", provider_connection_id: "orchestration-provider", model: "orchestration-model", agent_id: "default-agent" });
  const runner = new AgentDagRunner({
    turnHandler: async ({ sessionId }) => {
      const childSession = getSession(sessionId)!;
      const assistantMessage = createSessionMessage({ session_id: sessionId, role: "orchestrator", kind: "text", content: { text: "已完成调研。" } });
      return { session: childSession, assistantMessage };
    },
  });
  configureSubagentProvider(new AgentDagSubagentProvider(runner));
  configureAgentDagExecutionHandler(async ({ workspaceId, dagId }) => runner.run({ workspaceId, dagId }));
  try {
    const delegated = await executeConversationTool({
      session,
      call: {
        id: "four-city-salary",
        name: "delegate_batch",
        arguments: {
          name: "四城市人均年薪并行调研",
          objective: "并行调研广州、北京、上海、深圳的人均年薪及薪酬分布，并以汇总对比收尾。",
          idempotency_key: "four-city-salary",
          autonomy_mode: "assisted",
          tasks: ["广州", "北京", "上海", "深圳"].map((city) => ({ name: `${city}年薪调研`, objective: `调研${city}人均年薪及薪酬分布，注明数据年份和来源。`, agent_id: "r16-architect-sol", agent_version: 1, role: "worker" })),
          synthesis: { name: "四城市年薪汇总", objective: "汇总四城市年薪调研结果，输出对比表、排名与来源。", agent_id: "city-summary-orchestrator", agent_version: 1, role: "orchestrator" },
        },
      },
    });
    assert.equal(delegated.is_error, false, JSON.stringify(delegated.content));
    const dag = getAgentDag("default", String(delegated.content.dag_id))!;
    assert.equal(dag.nodes.length, 5);
    assert.equal(dag.nodes.filter((node) => node.binding_snapshot.agent_id === "r16-architect-sol").every((node) => node.role === "specialist"), true);
    assert.equal((delegated.content.task_ids as string[]).length, 4);
    assert.ok(delegated.content.synthesis_task_id);
    const runs = listAgentRuns().filter((run) => run.workflow_run_id === dag.dag_id);
    assert.equal(runs.length >= 5, true);
    assert.equal(dag.nodes.every((node) => node.binding_snapshot.model === "deepseek-v4-flash"), true);
    assert.equal(runs.filter((run) => run.binding_snapshot.model === "deepseek-v4-flash").length >= 4, true);
  } finally {
    configureSubagentProvider(null);
    configureAgentDagExecutionHandler(null);
  }
});

test("delegation returns the model-specific Agent binding error instead of a generic tool failure", async () => {
  resetTestRoot();
  configureAgents();
  const connection = upsertProviderConnection({ connection_id: "mismatched-model-provider", name: "Mismatched model", agent_runtime: "glm", provider: "glm", protocol: "openai-compatible", base_url: "https://mismatch.example", models: ["deepseek-v4-flash", "other-model"], default_model: "deepseek-v4-flash", api_key: "mismatch-secret", credential_source: "managed", credential_env: "GLM_API_KEY", status: "active", metadata: {} });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "initial deepseek verification", duration_ms: 1, model: "deepseek-v4-flash" });
  upsertAgentDefinition({ agentId: "r16-architect-sol", name: "Architecture specialist", createdBy: "test", version: { role: "specialist", model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "deepseek-v4-flash", allow_runtime_override: false }, tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 8 }, workspace_policy: { read: true, write: false, allowed_project_ids: [] } } });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "other model verification", duration_ms: 1, model: "other-model" });
  recordProviderConnectionVerification(connection.connection_id, { status: "failed", tested_at: new Date().toISOString(), detail: "deepseek probe failed", duration_ms: 1, model: "deepseek-v4-flash" });
  const session = createSession({ title: "Model mismatch", provider_connection_id: "orchestration-provider", model: "orchestration-model", agent_id: "default-agent" });
  const delegated = await executeConversationTool({ session, call: { id: "model-mismatch", name: "delegate_task", arguments: { name: "Research", objective: "Research salary data.", agent_id: "r16-architect-sol", agent_version: 1, role: "specialist", idempotency_key: "model-mismatch" } } });
  assert.equal(delegated.is_error, true);
  assert.equal(delegated.content.code, "agent_model_unverified");
  assert.equal(listAgentDags("default", session.session_id).length, 0);
});

test("delegation does not expose an unexpected Agent binding exception", async () => {
  resetTestRoot();
  configureAgents();
  const versionPath = path.join(AGENT_VERSIONS_DIR, "worker-agent", "1.json");
  const corrupted = JSON.parse(fs.readFileSync(versionPath, "utf8")) as Record<string, unknown>;
  corrupted.model_policy = null;
  fs.writeFileSync(versionPath, JSON.stringify(corrupted), "utf8");
  const session = createSession({ title: "Unexpected binding failure", provider_connection_id: "orchestration-provider", model: "orchestration-model", agent_id: "default-agent" });
  const delegated = await executeConversationTool({ session, call: { id: "unexpected-binding", name: "delegate_task", arguments: { name: "Research", objective: "Research salary data.", agent_id: "worker-agent", agent_version: 1, role: "worker", idempotency_key: "unexpected-binding" } } });
  assert.equal(delegated.is_error, true);
  assert.equal(delegated.content.code, "tool_execution_failed");
  assert.equal(String(delegated.content.message).includes("secret-unexpected-binding-detail"), false);
  assert.equal(listAgentDags("default", session.session_id).length, 0);
});

test("Direct route auto-upgrades when a Main Agent turn requests orchestration", async () => {
  resetTestRoot();
  configureAgents();
  const session = createSession({
    title: "Single agent boundary",
    provider_connection_id: "orchestration-provider",
    model: "orchestration-model",
    agent_id: "default-agent",
  });
  session.metadata.task_execution_route = {
    schema_version: 1,
    mode: "direct",
    template_id: null,
    template_version: null,
    source: "user",
    reason: "Keep this Task in the Main Agent.",
    updated_at: "2026-08-05T00:00:00.000Z",
  };
  saveSession(session);

  const recommendation = await executeConversationTool({
    session,
    call: { id: "single-workflow", name: "workflow_recommend", arguments: { intent: "Build with multiple Agents" } },
  });
  assert.equal(recommendation.is_error, false, JSON.stringify(recommendation.content));
  assert.equal(getTaskExecutionRoutePreference(session).mode, "auto");
  assert.equal((session.metadata.task_execution_route_auto_upgrade as { from_mode?: string }).from_mode, "direct");
  assert.equal(listSessionDagProposals(session.session_id).length, 0);
  assert.equal(listAgentDags("default").filter((dag) => dag.session_id === session.session_id).length, 0);
});

test("Main Agent reuses a confident published Workflow without creating a new definition", async () => {
  resetTestRoot();
  configureAgents();
  seedTemplate(buildPublishedTemplate({
    template_id: "production-full-stack-delivery",
    name: "Production full-stack delivery",
    description: "Plan product requirements, implement frontend and backend in parallel, test, independently review, and deploy a production web application.",
    agent_profile_bindings: { worker: "worker-agent", review: "reviewer-agent" },
    nodes: [
      {
        id: "worker",
        name: "Implementation",
        type: "agent_task",
        agent_id: "worker-agent",
        allowed_skills: [],
        config: { allowed_tools: ["workspace_read_text", "workspace_search"], output_contract: { result: "string" } },
        retry_policy: { max_attempts: 2, backoff_seconds: 1 },
        timeout_seconds: 900,
        parallelism: 1,
        approval_kind: null,
        human_input_schema: null,
      },
      {
        id: "review",
        name: "Independent review",
        type: "agent_task",
        agent_id: "reviewer-agent",
        allowed_skills: [],
        config: { allowed_tools: ["workspace_read_text"], output_contract: { verdict: "string" } },
        retry_policy: { max_attempts: 1, backoff_seconds: 0 },
        timeout_seconds: 600,
        parallelism: 1,
        approval_kind: null,
        human_input_schema: null,
      },
    ],
    edges: [{ from: "worker", to: "review", condition: null, label: "review" }],
    metadata: { domains: ["coding", "full-stack", "deployment"] },
  }));
  const session = createSession({
    title: "Reuse production delivery",
    provider_connection_id: "orchestration-provider",
    model: "orchestration-model",
    agent_id: "default-agent",
  });
  const intent = "Plan and build a production full-stack web application with frontend, backend, tests, independent review, and deployment.";
  authorizeDagSession(session, `Use a published Workflow to ${intent}`);
  const matched = await executeConversationTool({
    session,
    call: { id: "workflow-match", name: "workflow_recommend", arguments: { intent } },
  });
  assert.equal(matched.is_error, false, JSON.stringify(matched.content));
  assert.equal(matched.content.confident_match, true);
  assert.equal((matched.content.selected_template as { template_id?: string }).template_id, "production-full-stack-delivery");

  const proposed = await executeConversationTool({
    session,
    call: {
      id: "workflow-reuse-proposal",
      name: "dag_propose",
      arguments: {
        title: "Production delivery for this Task",
        objective: intent,
        template_id: "production-full-stack-delivery",
        idempotency_key: "reuse-production-delivery-v1",
      },
    },
  });
  assert.equal(proposed.is_error, false, JSON.stringify(proposed.content));
  assert.equal(proposed.content.workflow_reused, true);
  const proposalId = String((proposed.content.proposal as { proposal_id?: string }).proposal_id || "");
  const stored = getDagProposal(session.session_id, proposalId)!;
  assert.equal(stored.metadata.source_kind, "template");
  assert.equal(stored.metadata.execution_template_id, "production-full-stack-delivery");
  assert.equal(stored.metadata.execution_template_version, 1);
  assert.equal(stored.dag_definition?.source.kind, "template");
  assert.equal(stored.dag_definition?.source.template_id, "production-full-stack-delivery");
  assert.equal(stored.dag_definition?.nodes.length, 2);

  const repeated = await executeConversationTool({
    session,
    call: {
      id: "workflow-reuse-proposal-repeat",
      name: "dag_propose",
      arguments: {
        title: "Production delivery for this Task",
        objective: intent,
        template_id: "production-full-stack-delivery",
        idempotency_key: "reuse-production-delivery-v1",
      },
    },
  });
  assert.equal(repeated.is_error, false, JSON.stringify(repeated.content));
  assert.equal(repeated.content.created, false);
  assert.equal(repeated.content.converged, true);
  assert.equal(listSessionDagProposals(session.session_id).length, 1);
});

test("runtime ownership rejects arbitrary DAGs while preserving confirmed and delegated execution paths", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const session = createSession({ title: "Ownership boundary", provider_connection_id: "orchestration-provider", model: "orchestration-model", agent_id: "default-agent" });
  const arbitrary = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "direct:arbitrary", title: "Arbitrary DAG", objective: "Must not run", orchestratorBinding: main, createdBy: "test" });
  const delegated = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "delegate:ownership-test", title: "Delegated DAG", objective: "May run", orchestratorBinding: main, createdBy: "test" });
  const server = await startTestServer();
  try {
    const retiredCreate = await postJson(`${server.baseUrl}/api/agent-dags`, {
      session_id: session.session_id,
      title: "Bypass",
      objective: "Bypass Proposal",
    });
    assert.equal(retiredCreate.status, 410);
    assert.equal(retiredCreate.body.code, "direct_agent_dag_creation_retired");

    const retiredMutation = await postJson(`${server.baseUrl}/api/agent-dags/${arbitrary.dag_id}/tasks`, {
      name: "Injected node",
      objective: "Mutate runtime graph",
    });
    assert.equal(retiredMutation.status, 410);
    assert.equal(retiredMutation.body.code, "direct_agent_dag_mutation_retired");

    const rejectedApiRun = await postJson(`${server.baseUrl}/api/agent-dags/${arbitrary.dag_id}/run`, {});
    assert.equal(rejectedApiRun.status, 409);
    assert.equal(rejectedApiRun.body.code, "agent_dag_proposal_required");

    const rejectedToolRun = await executeConversationTool({
      session,
      call: { id: "run-arbitrary", name: "dag_run", arguments: { dag_id: arbitrary.dag_id } },
    });
    assert.equal(rejectedToolRun.is_error, true);
    assert.equal(rejectedToolRun.content.code, "agent_dag_proposal_required");

    const delegatedApiRun = await postJson(`${server.baseUrl}/api/agent-dags/${delegated.dag_id}/run`, {});
    assert.equal(delegatedApiRun.status, 202);
    assert.equal(delegatedApiRun.body.dag_id, delegated.dag_id);
    assert.equal(delegatedApiRun.body.proposal_id, null);
  } finally {
    await server.close();
  }
});

test("a Session run cannot create or confirm a Proposal from a selected template", async () => {
  resetTestRoot();
  const inheritedLegacyRunCreation = process.env.MY_MATE_ENABLE_LEGACY_RUN_CREATION;
  process.env.MY_MATE_ENABLE_LEGACY_RUN_CREATION = "0";
  configureAgents();
  seedTemplate(buildPublishedTemplate({
    template_id: "unmigrated-template",
    name: "Unmigrated template",
    agent_profile_bindings: { missing: "missing-agent" },
    nodes: [{
      id: "missing-worker",
      name: "Missing worker",
      type: "agent_task",
      agent_profile: "missing-agent",
      allowed_skills: [],
      config: { allowed_tools: [] },
      retry_policy: { max_attempts: 1, backoff_seconds: 0 },
      timeout_seconds: 60,
      parallelism: 1,
      approval_kind: null,
      human_input_schema: null,
    }],
    edges: [],
    metadata: {},
  }));
  const session = createSession({ title: "Fail closed", provider_connection_id: "orchestration-provider", model: "orchestration-model", agent_id: "default-agent" });
  session.current_goal = "Run an unmigrated template";
  saveSession(session);
  const server = await startTestServer();
  try {
    const run = await postJson(`${server.baseUrl}/api/sessions/${session.session_id}/runs`, {
      template_id: "unmigrated-template",
      validation_mode: "warn",
      inputs: { goal: session.current_goal },
    });
    assert.equal(run.status, 409);
    assert.equal(run.body.code, "proposal_confirmation_required");
    assert.equal(listRuns().length, 0);
    const proposals = listSessionDagProposals(session.session_id);
    assert.equal(proposals.length, 0);
  } finally {
    await server.close();
    if (inheritedLegacyRunCreation === undefined) delete process.env.MY_MATE_ENABLE_LEGACY_RUN_CREATION;
    else process.env.MY_MATE_ENABLE_LEGACY_RUN_CREATION = inheritedLegacyRunCreation;
  }
});

test("Sub Agent delegation projects a child AgentDag with inherited depth and cancellation lineage", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const rootSession = createSession({ title: "Root delegation", provider_connection_id: main.provider_connection_id, model: main.model, agent_id: "default-agent" });
  const parent = createAgentDag({ workspaceId: "default", sessionId: rootSession.session_id, idempotencyKey: "hierarchy-parent", title: "Parent", objective: "Delegate nested work", orchestratorBinding: main, policy: { max_delegation_depth: 3 }, createdBy: "test" });
  rootSession.metadata = { ...rootSession.metadata, latest_agent_dag_id: parent.dag_id, active_agent_dag_ids: [parent.dag_id] };
  saveSession(rootSession);
  const childSession = createSession({ title: "Nested orchestrator", provider_connection_id: main.provider_connection_id, model: main.model, agent_id: "default-agent" });
  childSession.metadata = { ...(childSession.metadata || {}), agent_dag_id: parent.dag_id, delegation_depth: 0, agent_binding_snapshot: main, subagent: true, coding_workspace_owner_session_id: rootSession.session_id };
  saveSession(childSession);
  configureAgentDagExecutionHandler(async ({ dagId }) => ({ ok: true, dag_id: dagId, queued: true }));
  try {
    const delegated = await executeConversationTool({ session: childSession, call: { id: "nested-delegate", name: "delegate_task", arguments: { name: "Nested work", objective: "Complete nested work", agent_id: "worker-agent", idempotency_key: "nested-work" } } });
    assert.equal(delegated.is_error, false, JSON.stringify(delegated.content));
    const child = getAgentDag("default", String(delegated.content.dag_id))!;
    assert.equal(child.parent_dag_id, parent.dag_id);
    assert.equal(child.delegation_depth, 1);
    assert.equal(child.policy.max_delegation_depth, 3);
    assert.equal(getSession(rootSession.session_id)?.metadata.latest_agent_dag_id, parent.dag_id);
    assert.deepEqual(getSession(rootSession.session_id)?.metadata.active_agent_dag_ids, [parent.dag_id, child.dag_id]);
    const projectionServer = await startTestServer();
    try {
      const projection = await getJson(`${projectionServer.baseUrl}/api/sessions/${encodeURIComponent(rootSession.session_id)}`);
      assert.equal(projection.status, 200);
      assert.equal(projection.body.agent_delegations.some((item: { dag_id?: string }) => item.dag_id === child.dag_id), true);
    } finally {
      await projectionServer.close();
    }
  } finally {
    configureAgentDagExecutionHandler(null);
  }
});

test("Main Agent proposes a complete DAG atomically and confirmation compilation pins every Agent", async () => {
  resetTestRoot();
  configureAgents();
  const connection = upsertProviderConnection({ connection_id: "session-selected-provider", name: "Session Selected Provider", agent_runtime: "glm", provider: "glm", protocol: "openai-compatible", base_url: "https://session-provider.example", models: ["session-selected-model"], default_model: "session-selected-model", api_key: "session-selected-secret", credential_source: "managed", credential_env: "GLM_API_KEY", status: "active", metadata: {} });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "deterministic test fixture", duration_ms: 1, model: "session-selected-model" });
  const session = authorizeDagSession(createSession({ title: "Unified orchestration", provider_connection_id: "session-selected-provider", model: "session-selected-model", agent_id: "default-agent" }), "Create a DAG Workflow to produce independently reviewed evidence.");
  const sessionBinding = createAgentBindingSnapshot({
    agentId: "default-agent",
    allowProviderOverride: true,
    providerConnectionId: "session-selected-provider",
    model: "session-selected-model",
  });
  const call = {
    id: "dag-propose",
    name: "dag_propose",
    arguments: {
      title: "Research and review",
      objective: "Produce independently reviewed evidence",
      idempotency_key: "unified-proposal",
      nodes: [
        { node_id: "research", name: "Local evidence", kind: "agent_task", objective: "Produce evidence", agent_id: "worker-agent", role: "worker", depends_on: [], allowed_tools: ["workspace_read_text"] },
        { node_id: "review", name: "Review", kind: "agent_task", objective: "Verify evidence", agent_id: "reviewer-agent", role: "reviewer", depends_on: ["research"], allowed_tools: ["workspace_read_text"], output_contract: { summary: "string" }, requires_upstream_evidence: true, outcome_path: "verdict" },
      ],
      edges: [{ edge_id: "research-review", from_node_id: "research", from_port: "success", to_node_id: "review", to_port: "input", label: "Review evidence" }],
    },
  };
  const proposed = await executeConversationTool({ session, call });
  assert.equal(proposed.is_error, false, JSON.stringify(proposed.content));
  const proposalId = String((proposed.content.proposal as { proposal_id?: string })?.proposal_id || "");
  const proposal = getDagProposal(session.session_id, proposalId)!;
  assert.equal(proposal.protocol_version, 1);
  assert.equal(proposal.orchestration_decision?.mode, "dynamic");
  assert.equal(proposal.dag_definition?.nodes.length, 2);
  assert.equal(proposal.dag_definition?.edges.length, 1);
  assert.equal(proposal.dag_definition?.nodes[1]?.metadata.requires_upstream_evidence, true);
  assert.equal(proposal.dag_definition?.nodes[1]?.metadata.outcome_path, "verdict");
  assert.equal(listAgentDags("default", session.session_id).length, 0);

  const duplicate = await executeConversationTool({ session, call: { ...call, id: "dag-propose-duplicate" } });
  assert.equal((duplicate.content.proposal as { proposal_id?: string })?.proposal_id, proposalId);
  assert.equal(listSessionDagProposals(session.session_id).length, 1);
  const converged = await executeConversationTool({ session, call: { ...call, id: "dag-propose-converged", arguments: { ...call.arguments, idempotency_key: "unified-proposal-retry" } } });
  assert.equal(converged.content.converged, true);
  assert.equal((converged.content.proposal as { proposal_id?: string })?.proposal_id, proposalId);
  assert.equal(listSessionDagProposals(session.session_id).length, 1);
  proposal.dag_definition!.nodes.find((node) => node.node_id === "review")!.output_contract = { summary: "string" };
  assert.equal("dag_definition" in (proposed.content.proposal as Record<string, unknown>), false);
  const invalidDefinitionRun = await executeConversationTool({ session, call: { id: "definition-status", name: "dag_status", arguments: { dag_id: proposal.dag_definition!.definition_id } } });
  assert.equal(invalidDefinitionRun.is_error, true);
  assert.equal(invalidDefinitionRun.content.code, "agent_dag_not_confirmed");

  assert.throws(
    () => compileDagProposalToAgentDag({ workspaceId: "default", proposal, orchestratorBinding: sessionBinding, createdBy: "test", availableToolNames: ["dag_status"] }),
    (error: unknown) => (error as { code?: string }).code === "agent_tool_unavailable",
  );
  assert.equal(listAgentDags("default", session.session_id).length, 0);

  proposal.metadata.inputs = { project: "gomoku", locale: "zh-CN" };
  proposal.dag_definition!.nodes[0]!.objective = "Create a Proposal only and wait for user confirmation. Do not execute.";
  proposal.mission_spec_contract = {
    executionContract: {
      schemaVersion: 1,
      status: "ready",
      deliverables: ["research-report.pdf"],
      acceptanceCriteria: ["The report exists and is reviewable."],
      verificationSteps: ["Open the generated PDF."],
      boundaries: [],
      openQuestions: [],
      completionRule: "all_required_deliverables_and_acceptance_criteria",
    },
  } as unknown as typeof proposal.mission_spec_contract;
  proposal.dag_definition!.initial_state = { project: "template-default", stage: "draft" };
  proposal.dag_definition!.state_schema = {
    type: "object",
    properties: {
      project: { type: "string" },
      stage: { type: "string" },
      locale: { type: "string" },
    },
    additionalProperties: false,
  };
  const compiled = compileDagProposalToAgentDag({ workspaceId: "default", proposal, orchestratorBinding: sessionBinding, createdBy: "test" });
  assert.equal(compiled.nodes.length, 2);
  assert.deepEqual(compiled.state, { project: "gomoku", stage: "draft", locale: "zh-CN" });
  assert.equal((compiled.state_schema.properties as Record<string, unknown>)._control !== undefined, true);
  assert.deepEqual((compiled.state_schema.properties as Record<string, unknown>).nodes, {
    type: "object",
    description: "Control Plane node result envelopes. Reserved for durable dependency handoff and recovery metadata.",
    additionalProperties: true,
  });
  assert.deepEqual((compiled.state_schema.properties as Record<string, unknown>).gates, {
    type: "object",
    description: "Control Plane Human Gate responses. Reserved for durable approval and input recovery metadata.",
    additionalProperties: true,
  });
  assert.equal(compiled.nodes[0]?.binding_snapshot.agent_id, "worker-agent");
  assert.equal(compiled.nodes[0]?.binding_snapshot.provider_connection_id, "orchestration-provider");
  assert.equal(compiled.nodes[0]?.binding_snapshot.model, "orchestration-model");
  assert.match(getAgentTask("default", compiled.nodes[0]!.task_id)?.objective || "", /execute the confirmed business work now/iu);
  assert.doesNotMatch(getAgentTask("default", compiled.nodes[0]!.task_id)?.objective || "", /wait for user confirmation/iu);
  assert.equal(compiled.nodes[1]?.binding_snapshot.agent_id, "reviewer-agent");
  assert.equal(compiled.nodes[1]?.binding_snapshot.provider_connection_id, "orchestration-provider");
  assert.equal(compiled.nodes[1]?.binding_snapshot.model, "orchestration-model");
  assert.equal(compiled.nodes[1]?.kind, "reviewer", "the bound Agent role must define the canonical runtime semantics");
  assert.deepEqual(compiled.nodes[1]?.depends_on, [compiled.nodes[0]?.node_id]);
  assert.equal(compiled.nodes[0]?.reviewer_node_id, compiled.nodes[1]?.node_id);
  assert.deepEqual(getAgentTask("default", compiled.nodes[0]!.task_id)?.expected_output.expected_artifacts, ["research-report.pdf"]);
  assert.equal(getAgentTask("default", compiled.nodes[1]!.task_id)?.context.review_task_id, compiled.nodes[0]?.task_id);
  const reviewerContract = getAgentTask("default", compiled.nodes[1]!.task_id)?.expected_output;
  assert.deepEqual((reviewerContract?.required as string[]).sort(), ["criteria", "issues", "required_revisions", "summary", "verdict"]);
  assert.equal(getConversationToolDefinitions().some((tool) => tool.name === "dag_propose"), true);
});

test("test-fixture Agents are excluded from discovery, proposals, capability ranking, and binding", async () => {
  resetTestRoot();
  configureAgents();
  const connection = upsertProviderConnection({ connection_id: "fixture-policy-provider", name: "Fixture policy provider", agent_runtime: "glm", provider: "glm", protocol: "openai-compatible", base_url: "https://fixture-policy.example", models: ["fixture-policy-model", "qa-real-model"], default_model: "fixture-policy-model", api_key: "fixture-policy-secret", credential_source: "managed", credential_env: "GLM_API_KEY", status: "active", metadata: {} });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "deterministic test fixture", duration_ms: 1, model: "fixture-policy-model" });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "deterministic test fixture", duration_ms: 1, model: "qa-real-model" });
  upsertAgentDefinition({ agentId: "fixture-policy-agent", name: "QA Test Analyst", metadata: { test_fixture: "policy-regression" }, version: { role: "worker", model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "fixture-policy-model", allow_runtime_override: false } } });
  upsertAgentDefinition({ agentId: "qa-test-analyst", name: "QA Test Analyst (real)", version: { role: "worker", model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "qa-real-model", allow_runtime_override: false } } });

  const session = authorizeDagSession(createSession({ title: "Fixture policy", provider_connection_id: "orchestration-provider", model: "orchestration-model", agent_id: "default-agent" }));
  const listed = await executeConversationTool({ session, call: { id: "fixture-agent-list", name: "agent_list", arguments: {} } });
  assert.equal(listed.is_error, false, JSON.stringify(listed.content));
  const listedIds = (listed.content.agents as Array<{ agent_id: string }>).map((agent) => agent.agent_id);
  assert.equal(listedIds.includes("fixture-policy-agent"), false);
  assert.equal(listedIds.includes("qa-test-analyst"), true);

  assert.throws(
    () => createAgentBindingSnapshot({ agentId: "fixture-policy-agent", providerConnectionId: connection.connection_id, model: "fixture-policy-model" }),
    (error: unknown) => (error as { code?: string }).code === "agent_test_fixture_excluded",
  );
  assert.doesNotThrow(() => createAgentBindingSnapshot({ agentId: "fixture-policy-agent", providerConnectionId: connection.connection_id, model: "fixture-policy-model", includeTestFixtures: true }));

  const capabilityPlan = resolveAgentCapabilities({ workspaceId: "default", missionId: "fixture-policy-mission", sessionId: session.session_id, missionRevisionId: "r1", requirements: [{ requirement_id: "worker", node_id: null, role: "worker", capability_tags: [], preferred_agent_id: "fixture-policy-agent", preferred_agent_version: null, required_skills: [], required_tools: [], model_constraints: { provider_connection_id: null, model: null, minimum_context_window: null }, memory_policy: {}, permission_policy: { workspace_read: false, workspace_write: false, autonomy_ceiling: null }, isolation_requirement: "auto", input_contract: {}, output_contract: {} }] });
  assert.deepEqual(capabilityPlan.candidates.worker, []);
  assert.equal(capabilityPlan.selected_bindings.worker, null);

  const proposed = await executeConversationTool({ session, call: { id: "fixture-agent-proposal", name: "dag_propose", arguments: { title: "Fixture assignment", objective: "Use the fixture", idempotency_key: "fixture-policy-proposal", nodes: [{ node_id: "fixture", name: "Fixture", kind: "agent_task", objective: "Do work", agent_id: "fixture-policy-agent", role: "worker", depends_on: [] }] } } });
  assert.equal(proposed.is_error, true);
  assert.equal(proposed.content.code, "proposal_agent_test_fixture_excluded");

  const alias = await executeConversationTool({ session, call: { id: "fixture-model-alias", name: "dag_propose", arguments: { title: "Fixture model", objective: "Use the fixture model", idempotency_key: "fixture-model-alias", nodes: [{ node_id: "fixture", name: "Fixture", kind: "agent_task", objective: "Do work", model: "fixture-policy-model", role: "worker", depends_on: [] }] } } });
  assert.equal(alias.is_error, true);
  assert.equal(alias.content.code, "proposal_model_agent_not_found");
});

test("dynamic DAG nodes inherit published Web tools when allowed_tools is omitted", async () => {
  resetTestRoot();
  configureAgents();
  upsertAgentDefinition({
    agentId: "web-main-agent",
    name: "Web Main Agent",
    createdBy: "test",
    version: {
      role: "orchestrator",
      model_policy: { routing_mode: "pinned", deployment_id: null, provider_connection_id: "orchestration-provider", model: "orchestration-model", allow_runtime_override: false },
      tool_policy: { allowed_tools: ["dag_propose", "dag_status", "web_search", "web_fetch"], denied_tools: [], max_tool_rounds: 8 },
      workspace_policy: { read: true, write: false, allowed_project_ids: [] },
    },
  });
  upsertAgentDefinition({
    agentId: "web-worker-agent",
    name: "Web Worker Agent",
    createdBy: "test",
    version: {
      role: "worker",
      model_policy: { routing_mode: "pinned", deployment_id: null, provider_connection_id: "orchestration-provider", model: "orchestration-model", allow_runtime_override: false },
      tool_policy: { allowed_tools: ["web_search", "web_fetch"], denied_tools: [], max_tool_rounds: 8 },
      workspace_policy: { read: true, write: false, allowed_project_ids: [] },
    },
  });
  const session = createSession({
    title: "Dynamic Web inheritance",
    provider_connection_id: "orchestration-provider",
    model: "orchestration-model",
    agent_id: "web-main-agent",
  });
  session.current_goal = "Create a DAG Workflow to research current official information.";
  saveSession(session);

  const proposed = await executeConversationTool({
    session,
    call: {
      id: "dynamic-web-inheritance",
      name: "dag_propose",
      arguments: {
        title: "Dynamic Web inheritance",
        objective: "Research current official information and return sourced findings.",
        idempotency_key: "dynamic-web-inheritance",
        nodes: [{
          node_id: "research",
          name: "Research",
          kind: "agent_task",
          objective: "Research current official information and return sourced findings.",
          agent_id: "web-worker-agent",
          role: "worker",
          depends_on: [],
        }],
      },
    },
  });
  assert.equal(proposed.is_error, false, JSON.stringify(proposed.content));
  const proposalId = String((proposed.content.proposal as { proposal_id?: string })?.proposal_id || "");
  const proposal = getDagProposal(session.session_id, proposalId)!;
  assert.equal(proposal.dag_definition?.nodes[0]?.metadata.allowed_tools_explicit, false);

  const main = createAgentBindingSnapshot({ agentId: "web-main-agent" });
  const dag = compileDagProposalToAgentDag({ workspaceId: "default", proposal, orchestratorBinding: main, createdBy: "test" });
  const task = getAgentTask("default", dag.nodes[0]!.task_id)!;
  assert.deepEqual(task.permission_ceiling.allowed_tools, ["web_search", "web_fetch"]);
});

test("Proposal compilation rejects any evidence-consuming root node before execution", async () => {
  resetTestRoot();
  configureAgents();
  const session = authorizeDagSession(createSession({ title: "Invalid evidence entry", provider_connection_id: "orchestration-provider", model: "orchestration-model", agent_id: "default-agent" }), "Create a DAG Workflow that audits upstream evidence.");
  const proposed = await executeConversationTool({
    session,
    call: {
      id: "evidence-root-proposal",
      name: "dag_propose",
      arguments: {
        title: "Invalid evidence root",
        objective: "Do not run an evidence consumer before producers finish",
        idempotency_key: "invalid-evidence-root",
        nodes: [{
          node_id: "audit",
          name: "Evidence Auditor",
          kind: "agent_task",
          objective: "Audit upstream evidence",
          agent_id: "worker-agent",
          role: "worker",
          depends_on: [],
          requires_upstream_evidence: true,
        }],
      },
    },
  });
  assert.equal(proposed.is_error, false, JSON.stringify(proposed.content));
  const proposalId = String((proposed.content.proposal as { proposal_id?: string })?.proposal_id || "");
  const proposal = getDagProposal(session.session_id, proposalId)!;
  assert.equal(proposal.dag_definition!.nodes[0]!.metadata.requires_upstream_evidence, true);
  assert.throws(
    () => compileDagProposalToAgentDag({
      workspaceId: "default",
      proposal,
      orchestratorBinding: createAgentBindingSnapshot({ agentId: "default-agent" }),
      createdBy: "test",
    }),
    (error: unknown) => (error as { code?: string }).code === "agent_node_entry_evidence_missing",
  );
  assert.equal(listAgentDags("default", session.session_id).length, 0);
});

test("Dynamic Proposal enrichment preserves caller-supplied explicit topology", async () => {
  resetTestRoot();
  configureAgents();
  const session = authorizeDagSession(createSession({ title: "Explicit topology", provider_connection_id: "orchestration-provider", model: "orchestration-model", agent_id: "default-agent" }), "Create a DAG Workflow using the supplied decision graph.");
  const proposed = await executeConversationTool({
    session,
    call: {
      id: "explicit-topology-proposal",
      name: "dag_propose",
      arguments: {
        title: "Explicit six-role topology",
        objective: "Architect, Frontend, Core Implementer, Tester, Technical Writer, and Reviewer follow the supplied decision graph.",
        idempotency_key: "explicit-six-role-topology",
        nodes: [
          { node_id: "architect", name: "Architect", kind: "agent_task", objective: "Define contracts", agent_id: "worker-agent", role: "worker", depends_on: [] },
          { node_id: "frontend", name: "Frontend", kind: "agent_task", objective: "Build UI", agent_id: "worker-agent", role: "worker", depends_on: ["architect"] },
          { node_id: "core", name: "Core Implementer", kind: "agent_task", objective: "Build state logic", agent_id: "worker-agent", role: "worker", depends_on: ["architect"] },
          { node_id: "tester", name: "Tester", kind: "agent_task", objective: "Choose the documentation route", agent_id: "worker-agent", role: "worker", depends_on: ["frontend", "core"], outcome_path: "decision", output_contract: { type: "object", properties: { decision: { type: "string", enum: ["document"] } }, required: ["decision"] } },
          { node_id: "writer", name: "Technical Writer", kind: "agent_task", objective: "Document tested behavior", agent_id: "worker-agent", role: "worker", depends_on: ["tester"] },
          { node_id: "reviewer", name: "Reviewer", kind: "reviewer", objective: "Review the documented delivery", agent_id: "reviewer-agent", role: "reviewer", depends_on: ["writer"], requires_upstream_evidence: true },
        ],
        edges: [
          { edge_id: "architect-frontend", from_node_id: "architect", from_port: "success", to_node_id: "frontend" },
          { edge_id: "architect-core", from_node_id: "architect", from_port: "success", to_node_id: "core" },
          { edge_id: "frontend-tester", from_node_id: "frontend", from_port: "success", to_node_id: "tester" },
          { edge_id: "core-tester", from_node_id: "core", from_port: "success", to_node_id: "tester" },
          { edge_id: "tester-writer", from_node_id: "tester", from_port: "document", to_node_id: "writer" },
          { edge_id: "writer-reviewer", from_node_id: "writer", from_port: "success", to_node_id: "reviewer" },
        ],
      },
    },
  });
  assert.equal(proposed.is_error, false, JSON.stringify(proposed.content));
  const proposalId = String((proposed.content.proposal as { proposal_id?: string })?.proposal_id || "");
  const definition = getDagProposal(session.session_id, proposalId)!.dag_definition!;
  assert.deepEqual(definition.edges.map((edge) => [edge.edge_id, edge.from_port, edge.from_node_id, edge.to_node_id]), [
    ["architect-frontend", "success", "architect", "frontend"],
    ["architect-core", "success", "architect", "core"],
    ["frontend-tester", "success", "frontend", "tester"],
    ["core-tester", "success", "core", "tester"],
    ["tester-writer", "document", "tester", "writer"],
    ["writer-reviewer", "success", "writer", "reviewer"],
  ]);
  assert.deepEqual(definition.nodes.find((node) => node.node_id === "writer")?.depends_on, ["tester"]);
});

test("Dynamic Proposal enrichment never appends inferred role nodes to an explicit graph", async () => {
  resetTestRoot();
  configureAgents();
  const session = authorizeDagSession(createSession({ title: "Exact explicit topology", provider_connection_id: "orchestration-provider", model: "orchestration-model", agent_id: "default-agent" }), "Create a DAG Workflow using exactly the supplied graph.");
  const proposed = await executeConversationTool({
    session,
    call: {
      id: "exact-explicit-topology",
      name: "dag_propose",
      arguments: {
        title: "Exact explicit topology",
        objective: "Test and review the result through exactly the supplied graph.",
        idempotency_key: "exact-explicit-topology",
        nodes: [
          { node_id: "work", name: "Work", kind: "agent_task", objective: "Return the bounded result", agent_id: "worker-agent", role: "worker", depends_on: [] },
          { node_id: "end", name: "End", kind: "end", objective: "Close the route", depends_on: ["work"] },
        ],
        edges: [{ edge_id: "work-end", from_node_id: "work", from_port: "success", to_node_id: "end" }],
      },
    },
  });
  assert.equal(proposed.is_error, false, JSON.stringify(proposed.content));
  const proposalId = String((proposed.content.proposal as { proposal_id?: string })?.proposal_id || "");
  const definition = getDagProposal(session.session_id, proposalId)!.dag_definition!;
  assert.deepEqual(definition.nodes.map((node) => node.node_id), ["work", "end"]);
  assert.deepEqual(definition.edges.map((edge) => edge.edge_id), ["work-end"]);
});

test("Proposal compilation preserves an explicit End node and routes into it", async () => {
  resetTestRoot();
  configureAgents();
  const session = authorizeDagSession(createSession({ title: "Explicit End", provider_connection_id: "orchestration-provider", model: "orchestration-model", agent_id: "default-agent" }), "Create a DAG Workflow with an explicit End route.");
  const proposed = await executeConversationTool({
    session,
    call: {
      id: "explicit-end-proposal",
      name: "dag_propose",
      arguments: {
        title: "Explicit End route",
        objective: "Route a structured worker decision into a durable End node.",
        idempotency_key: "explicit-end-route",
        nodes: [
          { node_id: "decision", name: "Release Decision", kind: "agent_task", objective: "Return finish", agent_id: "worker-agent", role: "worker", depends_on: [], outcome_path: "decision", output_contract: { type: "object", properties: { decision: { type: "string", enum: ["finish"] } }, required: ["decision"], additionalProperties: false } },
          { node_id: "end", name: "End", kind: "end", objective: "Close the selected branch", depends_on: ["decision"] },
        ],
        edges: [{ edge_id: "decision-end", from_node_id: "decision", from_port: "finish", to_node_id: "end" }],
      },
    },
  });
  assert.equal(proposed.is_error, false, JSON.stringify(proposed.content));
  const proposalId = String((proposed.content.proposal as { proposal_id?: string })?.proposal_id || "");
  const proposal = getDagProposal(session.session_id, proposalId)!;
  const compiled = compileDagProposalToAgentDag({
    workspaceId: "default",
    proposal,
    orchestratorBinding: createAgentBindingSnapshot({ agentId: "default-agent" }),
    createdBy: "test",
  });
  const endNode = compiled.nodes.find((node) => node.kind === "end")!;
  assert.ok(endNode);
  assert.equal(compiled.edges.find((edge) => edge.edge_id === "decision-end")?.to_node_id, endNode.node_id);
  assert.equal(compiled.nodes.find((node) => node.metadata.definition_node_id === "decision")?.metadata.outcome_path, "decision");

  let modelCalls = 0;
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    modelCalls += 1;
    const child = getSession(input.sessionId)!;
    return {
      session: child,
      assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: '{"decision":"finish"}' } }),
    };
  } });
  assert.equal((await runner.run({ workspaceId: "default", dagId: compiled.dag_id })).status, "completed");
  assert.equal(modelCalls, 1, "End must complete as a control node without invoking a model");
  assert.equal(getAgentDag("default", compiled.dag_id)?.nodes.find((node) => node.node_id === endNode.node_id)?.status, "completed");
  assert.equal(listAgentDagEvents({ workspaceId: "default", dagId: compiled.dag_id }).some((event) => event.node_id === endNode.node_id && event.type === "node.completed"), true);
});

test("invalid atomic DAG proposal leaves no Proposal or AgentDag partial state", async () => {
  resetTestRoot();
  configureAgents();
  const session = authorizeDagSession(createSession({ title: "Invalid orchestration", provider_connection_id: "orchestration-provider", model: "orchestration-model", agent_id: "default-agent" }), "Create a DAG Workflow, but reject invalid topology.");
  const result = await executeConversationTool({ session, call: { id: "invalid-dag-propose", name: "dag_propose", arguments: { title: "Invalid DAG", objective: "Must fail atomically", idempotency_key: "invalid-proposal", nodes: [{ node_id: "worker", name: "Worker", kind: "agent_task", objective: "Work", agent_id: "worker-agent", role: "worker", depends_on: ["missing"] }] } } });
  assert.equal(result.is_error, true);
  assert.equal(listSessionDagProposals(session.session_id).length, 0);
  assert.equal(listAgentDags("default", session.session_id).length, 0);
});

test("dynamic DAG proposal rejects a model name used as an Agent id without persisting partial state", async () => {
  resetTestRoot();
  configureAgents();
  const session = authorizeDagSession(createSession({ title: "Invalid Agent assignment", provider_connection_id: "orchestration-provider", model: "orchestration-model", agent_id: "default-agent" }), "Create a DAG Workflow with registered Agent assignments.");
  const result = await executeConversationTool({
    session,
    call: {
      id: "model-as-agent-id",
      name: "dag_propose",
      arguments: {
        title: "Invalid Agent assignment",
        objective: "Use one registered worker Agent.",
        idempotency_key: "model-as-agent-id",
        nodes: [{ node_id: "worker", name: "Worker", kind: "agent_task", objective: "Work", agent_id: "DeepSeek-V4-Flash", role: "worker", depends_on: [] }],
      },
    },
  });
  assert.equal(result.is_error, true);
  assert.equal(result.content.code, "proposal_model_used_as_agent_id");
  assert.equal(listSessionDagProposals(session.session_id).length, 0);
  assert.equal(listAgentDags("default", session.session_id).length, 0);
});

test("dynamic DAG proposal resolves a unique model preference to its published Agent", async () => {
  resetTestRoot();
  configureAgents(true);
  const uniqueConnection = upsertProviderConnection({ connection_id: "unique-research-provider", name: "Unique Research Provider", agent_runtime: "glm", provider: "glm", protocol: "openai-compatible", base_url: "https://unique-provider.example", models: ["unique-research-model"], default_model: "unique-research-model", api_key: "unique-research-secret", credential_source: "managed", credential_env: "GLM_API_KEY", status: "active", metadata: {} });
  recordProviderConnectionVerification(uniqueConnection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "test", duration_ms: 1, model: "unique-research-model" });
  upsertAgentDefinition({
    agentId: "unique-research-agent",
    name: "Unique Research Agent",
    createdBy: "test",
    version: {
      role: "worker",
      model_policy: { deployment_id: null, provider_connection_id: "unique-research-provider", model: "unique-research-model", allow_runtime_override: false },
      tool_policy: { allowed_tools: ["workspace_read_text", "web_search", "web_fetch"], denied_tools: [], max_tool_rounds: 4 },
      workspace_policy: { read: true, write: false, allowed_project_ids: [] },
    },
  });
  const session = authorizeDagSession(createSession({ title: "Model preference", provider_connection_id: "orchestration-provider", model: "orchestration-model", agent_id: "default-agent" }));

  for (const [idempotencyKey, node] of [
    ["explicit-model-preference", { model: "unique-research-model" }],
    ["model-in-agent-id", { agent_id: "unique-research-model" }],
  ] as const) {
    const result = await executeConversationTool({
      session,
      call: {
        id: idempotencyKey,
        name: "dag_propose",
        arguments: {
          title: "Resolved model preference",
          objective: "Assign the uniquely compatible research Agent.",
          idempotency_key: idempotencyKey,
          nodes: [{ node_id: "research", name: "Research", kind: "agent_task", objective: "Research", role: "worker", depends_on: [], ...node }],
        },
      },
    });
    assert.equal(result.is_error, false, JSON.stringify(result.content));
    const proposalId = String((result.content.proposal as { proposal_id?: string })?.proposal_id || "");
    const proposal = getDagProposal(session.session_id, proposalId);
    assert.equal(proposal?.dag_definition?.nodes[0]?.agent_selector?.agent_id, "unique-research-agent");
    assert.equal(proposal?.dag_definition?.nodes[0]?.metadata.requested_model, "unique-research-model");
    assert.equal(proposal?.assignments[0]?.agent_id, "unique-research-agent");
    assert.equal(proposal?.assignments[0]?.model, "unique-research-model");
  }
});

test("dynamic DAG proposal rejects an ambiguous model preference before persisting", async () => {
  resetTestRoot();
  configureAgents();
  const sharedConnection = upsertProviderConnection({ connection_id: "shared-research-provider", name: "Shared Research Provider", agent_runtime: "glm", provider: "glm", protocol: "openai-compatible", base_url: "https://shared-provider.example", models: ["shared-research-model"], default_model: "shared-research-model", api_key: "shared-research-secret", credential_source: "managed", credential_env: "GLM_API_KEY", status: "active", metadata: {} });
  recordProviderConnectionVerification(sharedConnection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "test", duration_ms: 1, model: "shared-research-model" });
  for (const agentId of ["shared-model-agent-a", "shared-model-agent-b"]) {
    upsertAgentDefinition({
      agentId,
      name: agentId,
      createdBy: "test",
      version: {
        role: "worker",
        model_policy: { deployment_id: null, provider_connection_id: "shared-research-provider", model: "shared-research-model", allow_runtime_override: false },
        tool_policy: { allowed_tools: ["workspace_read_text"], denied_tools: [], max_tool_rounds: 4 },
        workspace_policy: { read: true, write: false, allowed_project_ids: [] },
      },
    });
  }
  const session = authorizeDagSession(createSession({ title: "Ambiguous model", provider_connection_id: "orchestration-provider", model: "orchestration-model", agent_id: "default-agent" }));
  const result = await executeConversationTool({
    session,
    call: {
      id: "ambiguous-model",
      name: "dag_propose",
      arguments: {
        title: "Ambiguous model",
        objective: "Do not guess an Agent.",
        idempotency_key: "ambiguous-model",
        nodes: [{ node_id: "research", name: "Research", kind: "agent_task", objective: "Research", model: "shared-research-model", role: "worker", depends_on: [] }],
      },
    },
  });
  assert.equal(result.is_error, true);
  assert.equal(result.content.code, "proposal_model_agent_ambiguous");
  assert.match(String(result.content.message), /shared-model-agent-a.*shared-model-agent-b/u);
  assert.equal(listSessionDagProposals(session.session_id).length, 0);
  assert.equal(listAgentDags("default", session.session_id).length, 0);
});

test("DAG proposal keeps simulated research and live verification as distinct evidence stages", async () => {
  resetTestRoot();
  configureAgents(true);
  const session = authorizeDagSession(createSession({ title: "Evidence stages", provider_connection_id: "orchestration-provider", model: "orchestration-model", agent_id: "default-agent" }), "Create a DAG Workflow with a simulated research stage followed by live factual verification.");
  const missingStage = await executeConversationTool({
    session,
    call: {
      id: "missing-live-stage",
      name: "dag_propose",
      arguments: {
        title: "Missing verification",
        objective: "Simulate the initial study, then verify it live.",
        idempotency_key: "missing-live-stage",
        nodes: [{ node_id: "simulate", name: "Simulate", kind: "agent_task", objective: "Run a simulated study", agent_id: "worker-agent", role: "worker", depends_on: [], evidence_mode: "simulated", requires_live_verification: true }],
      },
    },
  });
  assert.equal(missingStage.is_error, true);
  assert.equal(missingStage.content.code, "proposal_live_verification_stage_missing");
  assert.equal(listSessionDagProposals(session.session_id).length, 0);

  const proposed = await executeConversationTool({
    session,
    call: {
      id: "complete-evidence-stages",
      name: "dag_propose",
      arguments: {
        title: "Separated evidence stages",
        objective: "Simulate the initial study, then verify it live.",
        idempotency_key: "complete-evidence-stages",
        nodes: [
          { node_id: "simulate", name: "Simulate", kind: "agent_task", objective: "Run a simulated study", agent_id: "worker-agent", role: "worker", depends_on: [], evidence_mode: "simulated", requires_live_verification: true },
          { node_id: "verify-live", name: "Verify live", kind: "agent_task", objective: "Perform live factual verification", agent_id: "worker-agent", role: "worker", depends_on: ["simulate"], evidence_mode: "live_verified" },
        ],
      },
    },
  });
  assert.equal(proposed.is_error, false, JSON.stringify(proposed.content));
  const proposalId = String((proposed.content.proposal as { proposal_id?: string })?.proposal_id || "");
  const definition = getDagProposal(session.session_id, proposalId)?.dag_definition;
  assert.equal(definition?.nodes.find((node) => node.node_id === "simulate")?.metadata.evidence_mode, "simulated");
  assert.equal(definition?.nodes.find((node) => node.node_id === "verify-live")?.metadata.evidence_mode, "live_verified");
});

test("Proposal compilation preserves pinned Agent routes while inheritable Agents use the Session route", async () => {
  resetTestRoot();
  configureAgents();
  const kimi = upsertProviderConnection({ connection_id: "kimi-inherit-provider", name: "KIMI Inherit Provider", agent_runtime: "glm", provider: "kimi", protocol: "openai-compatible", base_url: "https://kimi.example", models: ["k3"], default_model: "k3", api_key: "kimi-secret", credential_source: "managed", credential_env: "GLM_API_KEY", status: "active", metadata: {} });
  recordProviderConnectionVerification(kimi.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "test", duration_ms: 1, model: "k3" });
  const pinnedProvider = upsertProviderConnection({ connection_id: "pinned-worker-provider", name: "Pinned Worker Provider", agent_runtime: "glm", provider: "worker-provider", protocol: "openai-compatible", base_url: "https://worker.example", models: ["worker-model"], default_model: "worker-model", api_key: "worker-secret", credential_source: "managed", credential_env: "GLM_API_KEY", status: "active", metadata: {} });
  recordProviderConnectionVerification(pinnedProvider.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "test", duration_ms: 1, model: "worker-model" });
  upsertAgentDefinition({
    agentId: "worker-agent",
    name: "Worker Agent",
    createdBy: "test",
    version: {
      role: "worker",
      model_policy: { routing_mode: "pinned", deployment_id: null, provider_connection_id: pinnedProvider.connection_id, model: "worker-model", allow_runtime_override: false },
      tool_policy: { allowed_tools: ["workspace_read_text", "workspace_search"], denied_tools: [], max_tool_rounds: 8 },
      workspace_policy: { read: true, write: false, allowed_project_ids: [] },
    },
  });
  upsertAgentDefinition({
    agentId: "inherit-worker",
    name: "Inherit Worker",
    createdBy: "test",
    version: {
      role: "worker",
      model_policy: { routing_mode: "inherit", deployment_id: null, provider_connection_id: null, model: null, allow_runtime_override: true },
      tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 4 },
      workspace_policy: { read: true, write: false, allowed_project_ids: [] },
    },
  });
  const session = authorizeDagSession(createSession({ title: "KIMI inherited DAG", provider_connection_id: kimi.connection_id, model: "k3", agent_id: "default-agent" }), "Create a DAG Workflow and verify child Agent routing.");
  const proposed = await executeConversationTool({
    session,
    call: {
      id: "dag-propose-inherit-route",
      name: "dag_propose",
      arguments: {
        title: "Session-wide routing",
        objective: "Verify child Agent routing",
        idempotency_key: "inherit-route-proposal",
        nodes: [
          { node_id: "inherit", name: "Inherited Worker", kind: "agent_task", objective: "Use the Orchestrator route", agent_id: "inherit-worker", role: "worker", depends_on: [] },
          { node_id: "pinned", name: "Pinned Worker", kind: "agent_task", objective: "Use the pinned Agent route", agent_id: "worker-agent", role: "worker", depends_on: ["inherit"] },
        ],
      },
    },
  });
  assert.equal(proposed.is_error, false);
  const proposalId = String((proposed.content.proposal as { proposal_id?: string })?.proposal_id || "");
  const proposal = getDagProposal(session.session_id, proposalId)!;
  const orchestratorBinding = createAgentBindingSnapshot({
    agentId: "default-agent",
    allowProviderOverride: true,
    providerConnectionId: kimi.connection_id,
    model: "k3",
  });
  const compiled = compileDagProposalToAgentDag({ workspaceId: "default", proposal, orchestratorBinding, createdBy: "test" });

  assert.equal(compiled.nodes[0]?.binding_snapshot.agent_id, "inherit-worker");
  assert.equal(compiled.nodes[0]?.binding_snapshot.model_routing_policy?.routing_mode, "inherit");
  assert.equal(compiled.nodes[0]?.binding_snapshot.provider_connection_id, kimi.connection_id);
  assert.equal(compiled.nodes[0]?.binding_snapshot.model, "k3");
  assert.equal(compiled.nodes[1]?.binding_snapshot.agent_id, "worker-agent");
  assert.equal(compiled.nodes[1]?.binding_snapshot.model_routing_policy?.routing_mode, "pinned");
  assert.equal(compiled.nodes[1]?.binding_snapshot.provider_connection_id, pinnedProvider.connection_id);
  assert.equal(compiled.nodes[1]?.binding_snapshot.model, "worker-model");
});

test("explicit DAG structure gaps block Proposal confirmation before capability resolution", async () => {
  resetTestRoot();
  configureAgents();
  for (const [agentId, role] of [["research-a", "worker"], ["analyst", "specialist"], ["reviewer", "reviewer"]] as const) {
    upsertAgentDefinition({
      agentId,
      name: agentId,
      createdBy: "test",
      version: {
        role,
        model_policy: { deployment_id: null, provider_connection_id: "orchestration-provider", model: "orchestration-model", allow_runtime_override: false },
        tool_policy: { allowed_tools: ["workspace_read_text"], denied_tools: [], max_tool_rounds: 4 },
        workspace_policy: { read: true, write: false, allowed_project_ids: [] },
      },
    });
  }
  const objective = [
    "Proposal \u4f7f\u7528\u4ee5\u4e0b 5 \u4e2a\u8282\u70b9\uff1a",
    "1. Agent ID=research-a\uff0crole=worker\uff0c\u65e0\u524d\u7f6e\u4f9d\u8d56\u3002",
    "2. Agent ID=research-b\uff0crole=worker\uff0c\u65e0\u524d\u7f6e\u4f9d\u8d56\uff0c\u4e0e\u8282\u70b9 1 \u5e76\u884c\u3002",
    "3. Agent ID=analyst\uff0crole=specialist\uff0c\u540c\u65f6\u4f9d\u8d56\u8282\u70b9 1 \u548c 2\u3002",
    "4. Agent ID=writer\uff0crole=worker\uff0c\u4f9d\u8d56\u8282\u70b9 3\u3002",
    "5. Agent ID=reviewer\uff0crole=reviewer\uff0c\u4f9d\u8d56\u8282\u70b9 4\u3002",
  ].join("\n");
  const session = createSession({ title: "Explicit DAG conformance", provider_connection_id: "orchestration-provider", model: "orchestration-model", agent_id: "default-agent" });
  session.current_goal = `Create a DAG Workflow. ${objective}`;
  saveSession(session);
  const proposed = await executeConversationTool({
    session,
    call: {
      id: "explicit-dag-conformance",
      name: "dag_propose",
      arguments: {
        title: "Compressed Proposal",
        objective,
        idempotency_key: "explicit-dag-conformance",
        nodes: [
          { node_id: "research", name: "Research", kind: "agent_task", objective: "Research", agent_id: "research-a", role: "worker", depends_on: [] },
          { node_id: "analysis", name: "Analysis", kind: "agent_task", objective: "Analyze", agent_id: "analyst", role: "specialist", depends_on: ["research"] },
          { node_id: "review", name: "Review", kind: "reviewer", objective: "Review", agent_id: "reviewer", role: "reviewer", depends_on: ["analysis"] },
        ],
      },
    },
  });
  assert.equal(proposed.is_error, false, JSON.stringify(proposed.content));
  const proposalId = String((proposed.content.proposal as { proposal_id?: string })?.proposal_id || "");
  assert.equal((proposed.content as { reviewable?: boolean }).reviewable, false);
  assert.equal(getDagProposal(session.session_id, proposalId)?.status, "draft");
  assert.ok((getDagProposal(session.session_id, proposalId)?.warnings.length || 0) > 0);
  const server = await startTestServer();
  try {
    const confirmed = await postJson(`${server.baseUrl}/api/sessions/${session.session_id}/dag-proposals/${proposalId}/confirm`, { confirmed_by: "test", start: true });
    assert.equal(confirmed.status, 409, JSON.stringify(confirmed.body));
    assert.equal(confirmed.body.code, "dag_intent_conformance_failed");
    assert.equal(confirmed.body.intent_conformance.expected_node_count, 5);
    assert.equal(confirmed.body.intent_conformance.actual_node_count, 3);
    assert.deepEqual(confirmed.body.intent_conformance.missing_agent_ids, ["research-b", "writer"]);
    assert.match(confirmed.body.intent_conformance.gaps.join("\n"), /Dependency node 2 referenced by Agent analyst/);
    assert.equal(getDagProposal(session.session_id, proposalId)?.status, "draft");
    assert.equal(getDagProposal(session.session_id, proposalId)?.compiled_agent_dag_id, null);

    const definition = getDagProposal(session.session_id, proposalId)!.dag_definition!;
    const research = definition.nodes.find((node) => node.node_id === "research")!;
    const analysis = definition.nodes.find((node) => node.node_id === "analysis")!;
    const review = definition.nodes.find((node) => node.node_id === "review")!;
    const conformedDefinition = {
      ...definition,
      nodes: [
        research,
        { ...research, node_id: "research-b", agent_selector: { ...research.agent_selector!, agent_id: "research-b" } },
        { ...analysis, depends_on: ["research", "research-b"] },
        { ...research, node_id: "writer", agent_selector: { ...research.agent_selector!, agent_id: "writer" }, depends_on: ["analysis"] },
        { ...review, depends_on: ["writer"] },
        { ...review, node_id: "end", kind: "end" as const, agent_selector: null, depends_on: ["review"] },
      ],
    };
    assert.deepEqual(evaluateExplicitDagIntentConformance({ objective, definition: conformedDefinition }), {
      required: true,
      status: "passed",
      expected_node_count: 5,
      actual_node_count: 5,
      requested_agent_ids: ["research-a", "research-b", "analyst", "writer", "reviewer"],
      missing_agent_ids: [],
      required_artifacts: [],
      missing_artifacts: [],
      permission_intent: {
        required: false,
        restrictions: [],
        deny_web_access: false,
        deny_workspace_write: false,
        deny_command_tools: false,
      },
      permission_violations: [],
      gaps: [],
      warnings: [],
    });
    assert.deepEqual(
      evaluateExplicitDagIntentConformance({
        objective: "Review Agent capabilities before starting the confirmed workflow.",
        definition: conformedDefinition,
      }),
      {
        required: false,
        status: "not_required",
        expected_node_count: null,
        actual_node_count: 5,
        requested_agent_ids: [],
        missing_agent_ids: [],
        required_artifacts: [],
        missing_artifacts: [],
        permission_intent: {
          required: false,
          restrictions: [],
          deny_web_access: false,
          deny_workspace_write: false,
          deny_command_tools: false,
        },
        permission_violations: [],
        gaps: [],
        warnings: [],
      },
      "ordinary Agent capabilities prose must not be parsed as an explicit Agent ID",
    );
    const exactNumberedObjective = [
      "Use this exact graph:",
      "1. research: kind=agent_task, Agent ID=research-a, role=worker.",
      "2. research-b: kind=agent_task, Agent ID=research-b, role=worker.",
      "3. analysis: kind=agent_task, Agent ID=analyst, role=specialist.",
      "4. writer: kind=agent_task, Agent ID=writer, role=worker.",
      "5. review: kind=reviewer, Agent ID=reviewer, role=reviewer.",
      "6. end: kind=end.",
    ].join("\n");
    assert.equal(evaluateExplicitDagIntentConformance({
      objective: exactNumberedObjective,
      definition: conformedDefinition,
    }).status, "passed");
    const withUnexpectedRoleNode = {
      ...conformedDefinition,
      nodes: [
        ...conformedDefinition.nodes,
        { ...research, node_id: "role_test", agent_selector: { ...research.agent_selector!, agent_id: "worker-agent" } },
      ],
    };
    const unexpectedNodeConformance = evaluateExplicitDagIntentConformance({
      objective: exactNumberedObjective,
      definition: withUnexpectedRoleNode,
    });
    assert.equal(unexpectedNodeConformance.status, "failed");
    assert.equal(unexpectedNodeConformance.expected_node_count, 5);
    assert.equal(unexpectedNodeConformance.actual_node_count, 6);
    assert.match(unexpectedNodeConformance.gaps.join("\n"), /Expected 5 executable nodes/);
  } finally {
    await server.close();
  }
});

test("direct DAG compilation rejects explicit structure gaps without Proposal confirmation", async () => {
  resetTestRoot();
  configureAgents();
  const objective = [
    "Create a Proposal with exactly 3 nodes:",
    "1. Agent ID=worker-agent, role=worker, no prerequisite dependencies.",
    "2. Agent ID=missing-agent, role=worker, no prerequisite dependencies, parallel with node 1.",
    "3. Agent ID=reviewer-agent, role=reviewer, depends on nodes 1 and 2.",
  ].join("\n");
  const session = createSession({
    title: "Direct compile conformance",
    provider_connection_id: "orchestration-provider",
    model: "orchestration-model",
    agent_id: "default-agent",
  });
  authorizeDagSession(session, "Create a DAG Workflow with explicit Agent assignments.");
  const proposed = await executeConversationTool({
    session,
    call: {
      id: "direct-compile-conformance",
      name: "dag_propose",
      arguments: {
        title: "Compressed direct compile",
        objective,
        idempotency_key: "direct-compile-conformance",
        nodes: [{
          node_id: "work",
          name: "Work",
          kind: "agent_task",
          objective: "Produce the result",
          agent_id: "worker-agent",
          role: "worker",
          depends_on: [],
          allowed_tools: [],
        }, {
          node_id: "review",
          name: "Review",
          kind: "reviewer",
          objective: "Review the result",
          agent_id: "reviewer-agent",
          role: "reviewer",
          depends_on: ["work"],
          allowed_tools: [],
        }],
      },
    },
  });
  assert.equal(proposed.is_error, false, JSON.stringify(proposed.content));
  const proposalId = String((proposed.content.proposal as { proposal_id?: string })?.proposal_id || "");
  const proposal = getDagProposal(session.session_id, proposalId)!;

  assert.throws(
    () => compileDagProposalToAgentDag({
      workspaceId: "default",
      proposal,
      orchestratorBinding: createAgentBindingSnapshot({ agentId: "default-agent" }),
      createdBy: "test",
    }),
    (error: unknown) => {
      const failure = error as { code?: string; intent_conformance?: { status?: string; gaps?: string[] } };
      assert.equal(failure.code, "dag_intent_conformance_failed");
      assert.equal(failure.intent_conformance?.status, "failed");
      const gaps = failure.intent_conformance?.gaps?.join("\n") || "";
      assert.match(gaps, /Expected 3 executable nodes/);
      assert.match(gaps, /Required Agent missing-agent is missing/);
      assert.match(gaps, /Dependency node 2 referenced by Agent reviewer-agent/);
      return true;
    },
  );
});

test("explicit negative permission intent blocks confirmation and compiles a read-only ceiling after repair", async () => {
  resetTestRoot();
  configureAgents();
  const objective = "Analyze supplied evidence only. No web access, no Workspace writes, and no command tools.";
  const session = createSession({ title: "Permission intent", provider_connection_id: "orchestration-provider", model: "orchestration-model", agent_id: "default-agent" });
  session.current_goal = `Create a DAG Workflow. ${objective}`;
  saveSession(session);
  const proposed = await executeConversationTool({
    session,
    call: {
      id: "permission-intent-proposal",
      name: "dag_propose",
      arguments: {
        title: "Permission constrained Proposal",
        objective,
        idempotency_key: "permission-intent-proposal",
        nodes: [{
          node_id: "analysis",
          name: "Analysis",
          kind: "agent_task",
          objective: "Analyze local evidence",
          agent_id: "worker-agent",
          role: "worker",
          depends_on: [],
          allowed_tools: ["workspace_read_text", "web_search", "workspace_apply_operations", "workspace_run_command"],
        }],
      },
    },
  });
  assert.equal(proposed.is_error, false, JSON.stringify(proposed.content));
  const proposalId = String((proposed.content.proposal as { proposal_id?: string })?.proposal_id || "");
  const violatingProposal = getDagProposal(session.session_id, proposalId)!;
  assert.throws(
    () => compileDagProposalToAgentDag({
      workspaceId: "default",
      proposal: violatingProposal,
      orchestratorBinding: createAgentBindingSnapshot({ agentId: "default-agent" }),
      createdBy: "test",
    }),
    (error: unknown) => {
      const failure = error as {
        code?: string;
        intent_conformance?: { status?: string };
        permission_violations?: Array<{ tools?: string[] }>;
      };
      assert.equal(failure.code, "dag_intent_conformance_failed");
      assert.equal(failure.intent_conformance?.status, "failed");
      assert.deepEqual(failure.permission_violations?.[0]?.tools, [
        "web_search",
        "workspace_apply_operations",
        "workspace_run_command",
      ]);
      return true;
    },
  );

  const server = await startTestServer();
  try {
    const confirmed = await postJson(`${server.baseUrl}/api/sessions/${session.session_id}/dag-proposals/${proposalId}/confirm`, { confirmed_by: "test", start: true });
    assert.equal(confirmed.status, 409, JSON.stringify(confirmed.body));
    assert.equal(confirmed.body.code, "dag_intent_conformance_failed");
    assert.deepEqual(confirmed.body.intent_conformance.permission_intent.restrictions, ["web_access", "workspace_write", "command_tools"]);
    assert.deepEqual(confirmed.body.intent_conformance.permission_violations[0].tools, [
      "web_search",
      "workspace_apply_operations",
      "workspace_run_command",
    ]);
    assert.equal(getDagProposal(session.session_id, proposalId)?.compiled_agent_dag_id, null);
  } finally {
    await server.close();
  }

  const repairedProposal = updateDagProposal(session.session_id, proposalId, (current) => ({
    ...current,
    dag_definition: {
      ...current.dag_definition!,
      nodes: current.dag_definition!.nodes.map((node) => ({
        ...node,
        allowed_tools: node.node_id === "analysis" ? ["workspace_read_text"] : node.allowed_tools,
      })),
    },
  }))!;
  const compiled = compileDagProposalToAgentDag({
    workspaceId: "default",
    proposal: repairedProposal,
    orchestratorBinding: createAgentBindingSnapshot({ agentId: "default-agent" }),
    createdBy: "test",
  });
  const task = getAgentTask("default", compiled.nodes[0]!.task_id)!;
  assert.deepEqual(task.permission_ceiling.allowed_tools, ["workspace_read_text"]);
  assert.equal(task.permission_ceiling.workspace_write, false);
});

test("confirmed Proposal execution uses its compiled AgentDag and locks the reviewed revision", async () => {
  resetTestRoot();
  configureAgents();
  const session = createSession({ title: "Canonical execution", provider_connection_id: "orchestration-provider", model: "orchestration-model", agent_id: "default-agent" });
  session.current_goal = "Create a DAG Workflow and execute the reviewed multi-Agent graph";
  saveSession(session);
  const proposed = await executeConversationTool({
    session,
    call: {
      id: "canonical-run-proposal",
      name: "dag_propose",
      arguments: {
        title: "Canonical execution",
        objective: "Produce and review one result",
        idempotency_key: "canonical-run-proposal",
        nodes: [
          { node_id: "work", name: "Work", kind: "agent_task", objective: "Produce the result", agent_id: "worker-agent", role: "worker", depends_on: [], allowed_tools: [] },
          { node_id: "review", name: "Review", kind: "reviewer", objective: "Review the result", agent_id: "reviewer-agent", role: "reviewer", depends_on: ["work"], allowed_tools: [] },
        ],
      },
    },
  });
  const proposalId = String((proposed.content.proposal as { proposal_id?: string })?.proposal_id || "");
  const providerFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    const responseContent = JSON.stringify(body).includes("required_revisions")
      ? '{"verdict":"accepted","criteria":[{"name":"result","passed":true,"detail":"Result is complete."}],"issues":[],"required_revisions":[]}'
      : "Agent result complete.";
    if (body.stream === true) {
      return new Response([
        `data: ${JSON.stringify({ model: "orchestration-model", choices: [{ delta: { content: responseContent }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 8 } })}\n\n`,
        "data: [DONE]\n\n",
      ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    return new Response(JSON.stringify({
      id: "chatcmpl_agent_dag",
      model: "orchestration-model",
      choices: [{ index: 0, message: { role: "assistant", content: responseContent }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 8 },
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const server = await startTestServer({ conversation: { fetchImpl: providerFetch } });
  try {
    const confirmed = await postJson(`${server.baseUrl}/api/sessions/${session.session_id}/dag-proposals/${proposalId}/confirm`, { confirmed_by: "test", start: true });
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
    const dagId = String(confirmed.body.proposal.compiled_agent_dag_id || "");
    assert.ok(dagId.startsWith("agent_dag_"));
    assert.equal(confirmed.body.execution.execution_kind, "agent_dag");
    assert.equal(confirmed.body.execution.agent_dag_id, dagId);

    const locked = await fetch(`${server.baseUrl}/api/sessions/${session.session_id}/dag-proposals/${proposalId}/assignments`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ assignments: [] }),
    });
    assert.equal(locked.status, 409);
    assert.equal((await locked.json() as { code: string }).code, "proposal_locked");

    assert.equal(listRuns().length, 0);

    const deadline = Date.now() + 5_000;
    while (!getAgentDag("default", dagId) || !["completed", "failed", "waiting_human"].includes(getAgentDag("default", dagId)!.status)) {
      if (Date.now() > deadline) throw new Error("Agent DAG did not reach a terminal state.");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(
      getAgentDag("default", dagId)?.status,
      "completed",
      JSON.stringify({
        dag: getAgentDag("default", dagId),
        results: getAgentDag("default", dagId)?.nodes.flatMap((node) => listAgentResults(node.task_id)),
      }),
    );
    assert.equal(getSession(session.session_id)?.metadata.latest_agent_dag_id, dagId);
    const agentRuns = listAgentRuns("default").filter((run) => run.workflow_run_id === dagId);
    const rootRuns = agentRuns.filter((run) =>
      run.node_run_id === null &&
      run.binding_snapshot.agent_role === "orchestrator" &&
      run.metadata.orchestration_phase !== "reduce"
    );
    assert.equal(rootRuns.length, 1);
    assert.equal(agentRuns.filter((run) => run.node_run_id !== null).every((run) => run.parent_agent_run_id === rootRuns[0]?.agent_run_id), true);
    assert.equal(listSessionMessages(session.session_id).filter((message) => message.kind === "run_card" && message.content.event === "started" && message.content.agent_dag_id === dagId).length, 1);
    const activityMessages = listSessionMessages(session.session_id).filter((message) => message.kind === "agent_activity" && message.content.agent_dag_id === dagId);
    assert.equal(activityMessages.filter((message) => message.content.event === "started" && message.content.child_session_id).length, 2);
    assert.equal(activityMessages.filter((message) => message.content.event === "completed" && message.content.child_session_id).length, 2);
    const aggregationDeadline = Date.now() + 5_000;
    while (getSession(session.session_id)?.metadata.latest_aggregated_agent_dag_id !== dagId) {
      if (Date.now() > aggregationDeadline) throw new Error("Main Agent did not aggregate the terminal DAG result.");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const summary = listSessionMessages(session.session_id).find((message) => message.content.orchestration_summary === true);
    assert.ok(summary);
    assert.equal(summary?.content.agent_dag_id, dagId);
    assert.deepEqual(summary?.content.active_skills, [], "Internal DAG synthesis must not auto-activate a user-facing Skill.");
    const runtimeFacts = summary?.content.runtime_facts as {
      schema_version: number;
      dag: { dag_id: string; status: string };
      orchestrator: { agent_id: string; provider_connection_id: string; model: string };
      nodes: Array<{
        node_id: string;
        agent_id: string;
        agent_version: number;
        provider_connection_id: string;
        model: string;
        allowed_tools: string[];
        allowed_skills: Array<{ skill_id: string; version: string | null }>;
        status: string;
        latest_agent_run_id: string | null;
        latest_agent_run_status: string | null;
        artifacts: unknown[];
        verification: { status: string } | null;
      }>;
    };
    assert.equal(runtimeFacts.schema_version, 1);
    assert.equal(runtimeFacts.dag.dag_id, dagId);
    assert.equal(runtimeFacts.dag.status, "completed");
    assert.equal(runtimeFacts.orchestrator.agent_id, "default-agent");
    assert.equal(runtimeFacts.orchestrator.provider_connection_id, "orchestration-provider");
    assert.equal(runtimeFacts.orchestrator.model, "orchestration-model");
    assert.equal(runtimeFacts.nodes.length, 2);
    assert.deepEqual(runtimeFacts.nodes.map((node) => node.agent_id), ["worker-agent", "reviewer-agent"]);
    assert.equal(runtimeFacts.nodes.every((node) => node.agent_version === 1), true);
    assert.equal(runtimeFacts.nodes.every((node) => node.provider_connection_id === "orchestration-provider"), true);
    assert.equal(runtimeFacts.nodes.every((node) => node.model === "orchestration-model"), true);
    assert.equal(runtimeFacts.nodes.every((node) => node.status === "completed"), true);
    assert.equal(runtimeFacts.nodes.every((node) => node.latest_agent_run_id && node.latest_agent_run_status === "completed"), true);
    assert.deepEqual(runtimeFacts.nodes[0]?.allowed_tools, []);
    assert.deepEqual(runtimeFacts.nodes[0]?.allowed_skills, []);
    assert.equal(runtimeFacts.nodes[0]?.artifacts.length, 0);
    assert.equal(runtimeFacts.nodes[0]?.verification?.status, "verified");
    const terminal = await postJson(`${server.baseUrl}/api/agent-dags/${dagId}/run`, {});
    assert.equal(terminal.status, 200);
    assert.equal(terminal.body.terminal, true);
    assert.equal(listSessionMessages(session.session_id).filter((message) => message.content.orchestration_summary === true).length, 1);
  } finally {
    await server.close();
  }
});

test("Proposal confirmation persists compile errors and clears them after a successful retry", async () => {
  resetTestRoot();
  configureAgents();
  const session = createSession({
    title: "Proposal confirmation retry",
    provider_connection_id: "orchestration-provider",
    model: "orchestration-model",
    agent_id: "default-agent",
  });
  authorizeDagSession(session, "Create a DAG Workflow and compile one worker after correcting its output contract.");
  const proposed = await executeConversationTool({
    session,
    call: {
      id: "proposal-confirmation-retry",
      name: "dag_propose",
      arguments: {
        title: "Proposal confirmation retry",
        objective: "Compile one worker after correcting its output contract",
        idempotency_key: "proposal-confirmation-retry",
        nodes: [{
          node_id: "work",
          name: "Work",
          kind: "agent_task",
          objective: "Produce a result",
          agent_id: "worker-agent",
          role: "worker",
          depends_on: [],
          allowed_tools: [],
        }],
      },
    },
  });
  assert.equal(proposed.is_error, false, JSON.stringify(proposed.content));
  const proposalId = String((proposed.content.proposal as { proposal_id?: string })?.proposal_id || "");
  updateDagProposal(session.session_id, proposalId, (current) => ({
    ...current,
    dag_definition: current.dag_definition
      ? {
          ...current.dag_definition,
          nodes: current.dag_definition.nodes.map((node) =>
            node.node_id === "work"
              ? { ...node, output_contract: { type: "not-a-json-schema-type" } }
              : node
          ),
        }
      : null,
  }));

  const server = await startTestServer();
  try {
    const failed = await postJson(
      `${server.baseUrl}/api/sessions/${session.session_id}/dag-proposals/${proposalId}/confirm`,
      { confirmed_by: "test" },
    );
    assert.equal(failed.status, 409, JSON.stringify(failed.body));
    assert.equal(failed.body.code, "agent_contract_schema_invalid");
    assert.equal(failed.body.stage, "compile");
    assert.equal(failed.body.proposal.status, "review_ready");
    assert.equal(failed.body.proposal.compiled_agent_dag_id, null);
    assert.deepEqual(failed.body.proposal.metadata.last_confirmation_error, {
      stage: "compile",
      code: "agent_contract_schema_invalid",
      message: failed.body.message,
      occurred_at: failed.body.proposal.metadata.last_confirmation_error.occurred_at,
    });
    assert.ok(failed.body.proposal.metadata.last_confirmation_error.occurred_at);

    updateDagProposal(session.session_id, proposalId, (current) => ({
      ...current,
      dag_definition: current.dag_definition
        ? {
            ...current.dag_definition,
            nodes: current.dag_definition.nodes.map((node) =>
              node.node_id === "work"
                ? { ...node, output_contract: { type: "object" } }
                : node
            ),
          }
        : null,
    }));
    const confirmed = await postJson(
      `${server.baseUrl}/api/sessions/${session.session_id}/dag-proposals/${proposalId}/confirm`,
      { confirmed_by: "test" },
    );
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
    assert.equal(confirmed.body.proposal.status, "confirmed");
    assert.ok(String(confirmed.body.proposal.compiled_agent_dag_id || "").startsWith("agent_dag_"));
    assert.equal("last_confirmation_error" in confirmed.body.proposal.metadata, false);
    assert.equal("last_confirmation_error" in getDagProposal(session.session_id, proposalId)!.metadata, false);
  } finally {
    await server.close();
  }
});

test("terminal Agent DAG retries only the failed Main Agent summary", async () => {
  resetTestRoot();
  configureAgents();
  const session = createSession({
    title: "Aggregation recovery",
    provider_connection_id: "orchestration-provider",
    model: "orchestration-model",
    agent_id: "default-agent",
  });
  authorizeDagSession(session, "Create a DAG Workflow and preserve completed node work while recovering the final summary.");
  const proposed = await executeConversationTool({
    session,
    call: {
      id: "aggregation-recovery-proposal",
      name: "dag_propose",
      arguments: {
        title: "Aggregation recovery",
        objective: "Preserve completed node work while recovering the final summary",
        idempotency_key: "aggregation-recovery-proposal",
        nodes: [{
          node_id: "work",
          name: "Completed work",
          kind: "agent_task",
          objective: "Produce durable work",
          agent_id: "worker-agent",
          role: "worker",
          depends_on: [],
          allowed_tools: [],
        }],
      },
    },
  });
  const proposalId = String((proposed.content.proposal as { proposal_id?: string })?.proposal_id || "");
  let synthesisAttempts = 0;
  let allowSynthesis = false;
  const providerFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as { messages?: Array<{ content?: string }> };
    assert.match(String(body.messages?.at(-1)?.content || ""), /Act as the Main Agent completing a multi-Agent task/u);
    synthesisAttempts += 1;
    if (!allowSynthesis) {
      return new Response(JSON.stringify({ error: { message: "temporary synthesis failure" } }), {
        status: 503,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response([
      'data: {"model":"orchestration-model","choices":[{"delta":{"content":"已完成最终汇总，所有持久节点结果均已保留。"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":8}}\n\n',
      "data: [DONE]\n\n",
    ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const server = await startTestServer({ conversation: { fetchImpl: providerFetch } });
  try {
    const confirmed = await postJson(
      `${server.baseUrl}/api/sessions/${session.session_id}/dag-proposals/${proposalId}/confirm`,
      { confirmed_by: "test" },
    );
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
    const dagId = String(confirmed.body.proposal.compiled_agent_dag_id || "");
    const dag = getAgentDag("default", dagId)!;
    dag.status = "running";
    dag.nodes.forEach((node) => {
      node.status = "running";
      const task = getAgentTask("default", node.task_id)!;
      task.status = "running";
      saveAgentTask(task);
    });
    saveAgentDag(dag);
    dag.status = "completed";
    dag.nodes.forEach((node) => {
      node.status = "completed";
      const task = getAgentTask("default", node.task_id)!;
      task.status = "completed";
      saveAgentTask(task);
      saveAgentResult({
        task_id: task.task_id,
        agent_run_id: `aggregation-recovery-${node.node_id}`,
        producer_node_id: node.node_id,
        producer_task_id: task.task_id,
        status: "completed",
        summary: "Completed work accepted for final aggregation.",
        output: {},
        artifact_refs: [],
        verification: { status: "verified", reviewer_agent_run_id: null, evidence: {} },
        error_code: null,
      });
    });
    saveAgentDag(dag);
    const currentSession = getSession(session.session_id)!;
    currentSession.metadata = { ...currentSession.metadata, latest_agent_dag_id: dagId };
    saveSession(currentSession);
    const sourceMessage = createSessionMessage({
      session_id: session.session_id,
      role: "user",
      kind: "text",
      content: { text: "Recover the final summary after the DAG retry." },
    });
    const failedCheckpoint = beginTaskCheckpoint({
      session: getSession(session.session_id)!,
      sourceUserMessageId: sourceMessage.message_id,
    });
    transitionTaskCheckpoint(failedCheckpoint, {
      status: "failed",
      reason: "unrecoverable_error",
      detail: "The earlier parent turn failed before the DAG recovered.",
      nextAction: "Retry the DAG summary.",
    });

    const failed = await postJson(`${server.baseUrl}/api/agent-dags/${dagId}/aggregate`, {});
    assert.equal(failed.status, 502, JSON.stringify(failed.body));
    assert.equal(failed.body.aggregation.status, "failed");
    assert.equal(failed.body.aggregation.can_retry, true);
    assert.equal(getSession(session.session_id)?.status, "waiting_human");
    assert.equal(listAgentRuns("default").filter((run) => run.metadata.orchestration_phase === "reduce").length, 1);

    const failedProviderAttempts = synthesisAttempts;
    allowSynthesis = true;
    const recovered = await postJson(`${server.baseUrl}/api/agent-dags/${dagId}/aggregate`, {});
    assert.equal(recovered.status, 200, JSON.stringify(recovered.body));
    assert.equal(recovered.body.aggregation.status, "completed");
    assert.equal(recovered.body.aggregation.attempt_count, 2);
    assert.ok(synthesisAttempts > failedProviderAttempts);
    assert.equal(listSessionMessages(session.session_id).filter((message) => message.content.orchestration_summary === true).length, 1);
    assert.equal(listAgentRuns("default").filter((run) => run.metadata.orchestration_phase === "reduce").length, 2);
    assert.equal(getSession(session.session_id)?.status, "waiting_human");
    assert.equal(getTaskCheckpoint(session.session_id, failedCheckpoint.checkpoint_id)?.status, "failed");
    const reviewCheckpoint = getLatestTaskCheckpoint(session.session_id);
    assert.ok(reviewCheckpoint);
    assert.notEqual(reviewCheckpoint.checkpoint_id, failedCheckpoint.checkpoint_id);
    assert.equal(reviewCheckpoint.status, "waiting_human");
    assert.equal(reviewCheckpoint.source_assistant_message_id, listSessionMessages(session.session_id).find((message) => message.content.orchestration_summary === true)?.message_id);
    assert.equal(reviewCheckpoint.next_action, "Review the Main Agent summary and returned artifacts.");
    const checkpointCountAfterRecovery = listTaskCheckpoints(session.session_id).length;
    const eventCountAfterRecovery = listAgentDagEvents({ workspaceId: "default", dagId }).length;
    const reducerRunCountAfterRecovery = listAgentRuns("default").filter((run) => run.metadata.orchestration_phase === "reduce").length;
    const summaryCountAfterRecovery = listSessionMessages(session.session_id).filter((message) => message.content.orchestration_summary === true).length;

    const alreadyCompleted = await postJson(`${server.baseUrl}/api/agent-dags/${dagId}/aggregate`, {});
    assert.equal(alreadyCompleted.status, 200);
    assert.equal(alreadyCompleted.body.already_completed, true);
    assert.equal(listAgentDagEvents({ workspaceId: "default", dagId }).length, eventCountAfterRecovery);
    assert.equal(listAgentRuns("default").filter((run) => run.metadata.orchestration_phase === "reduce").length, reducerRunCountAfterRecovery);
    assert.equal(listSessionMessages(session.session_id).filter((message) => message.content.orchestration_summary === true).length, summaryCountAfterRecovery);
    assert.equal(listTaskCheckpoints(session.session_id).length, checkpointCountAfterRecovery);
  } finally {
    await server.close();
  }
});

test("late Agent DAG aggregation does not replace a newer failed parent checkpoint", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const session = createSession({
    title: "Late aggregation",
    provider_connection_id: main.provider_connection_id,
    model: main.model,
    agent_id: "default-agent",
  });
  const dag = createAgentDag({
    workspaceId: "default",
    sessionId: session.session_id,
    idempotencyKey: "late-aggregation",
    title: "Late aggregation",
    objective: "Do not overwrite a newer task checkpoint",
    orchestratorBinding: main,
    createdBy: "test",
  });
  const added = addAgentDagTask({ dag, name: "Completed work", objective: "Produce accepted work", binding: worker, idempotencyKey: "late-aggregation-work" });
  const timestamp = new Date().toISOString();
  saveDagProposal({
    protocol_version: 1,
    proposal_id: "late-aggregation-proposal",
    mission_id: session.session_id,
    session_id: session.session_id,
    orchestrator_agent_id: main.agent_id,
    source_message_id: null,
    source_revision: null,
    source_option: null,
    status: "confirmed",
    title: dag.title,
    summary: dag.objective,
    mission_spec_contract: null,
    planner_context: { provider_id: null, model: null, orchestrator_agent_id: main.agent_id, system_prompt_summary: null, fallback_used: false, fallback_reason: null },
    dag_draft: {},
    route_compare: null,
    assignments: [],
    orchestration_decision: null,
    dag_definition: null,
    compiled_agent_dag_id: dag.dag_id,
    compiled_at: timestamp,
    warnings: [],
    checklist: [],
    created_at: timestamp,
    updated_at: timestamp,
    confirmed_at: timestamp,
    confirmed_by: "test",
    rejected_at: null,
    rejected_by: null,
    superseded_at: null,
    superseded_by_proposal_id: null,
    supersedes_proposal_id: null,
    metadata: {},
  });
  const server = await startTestServer({
    conversation: {
      fetchImpl: async () => {
        const current = getSession(session.session_id)!;
        current.metadata = { ...current.metadata, latest_agent_dag_id: "agent_dag_newer" };
        saveSession(current);
        return new Response([
          'data: {"model":"orchestration-model","choices":[{"delta":{"content":"Late DAG summary."},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1}}\n\n',
          "data: [DONE]\n\n",
        ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
      },
    },
  });
  try {
    dag.status = "running";
    dag.nodes[0]!.status = "running";
    added.task.status = "running";
    saveAgentTask(added.task);
    saveAgentDag(dag);
    dag.status = "completed";
    dag.nodes[0]!.status = "completed";
    added.task.status = "completed";
    saveAgentTask(added.task);
    saveAgentResult({
      task_id: added.task.task_id,
      agent_run_id: "late-aggregation-work",
      producer_node_id: added.node.node_id,
      producer_task_id: added.task.task_id,
      status: "completed",
      summary: "Accepted work.",
      output: {},
      artifact_refs: [],
      verification: { status: "verified", reviewer_agent_run_id: null, evidence: {} },
      error_code: null,
    });
    saveAgentDag(dag);
    const newerSession = getSession(session.session_id)!;
    newerSession.metadata = { ...newerSession.metadata, latest_agent_dag_id: dag.dag_id };
    saveSession(newerSession);
    const sourceMessage = createSessionMessage({
      session_id: session.session_id,
      role: "user",
      kind: "text",
      content: { text: "Continue the newer task." },
    });
    const newerFailedCheckpoint = beginTaskCheckpoint({ session: newerSession, sourceUserMessageId: sourceMessage.message_id });
    transitionTaskCheckpoint(newerFailedCheckpoint, {
      status: "failed",
      reason: "unrecoverable_error",
      detail: "The newer parent turn failed.",
      nextAction: "Review the newer task failure.",
    });
    const aggregated = await postJson(`${server.baseUrl}/api/agent-dags/${dag.dag_id}/aggregate`, {});
    assert.equal(aggregated.status, 200, JSON.stringify(aggregated.body));
    assert.equal(listTaskCheckpoints(session.session_id).length, 1);
    assert.equal(getLatestTaskCheckpoint(session.session_id)?.checkpoint_id, newerFailedCheckpoint.checkpoint_id);
    assert.equal(getLatestTaskCheckpoint(session.session_id)?.status, "failed");
  } finally {
    await server.close();
  }
});

test("Agent DAG recovery retries only failed nodes and increments AgentRun attempts", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const session = createSession({ title: "Recovery", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "recovery-dag", title: "Recovery DAG", objective: "Recover failed work", orchestratorBinding: main, policy: { max_total_agent_runs: 4 }, createdBy: "test" });
  const added = addAgentDagTask({ dag, name: "Retry worker", objective: "Eventually succeed", binding: worker, idempotencyKey: "retry-worker" });
  let calls = 0;
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    calls += 1;
    if (calls === 1) throw new Error("Transient failure");
    const child = getSession(input.sessionId)!;
    const assistantMessage = createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: "Recovered output." } });
    return { session: child, assistantMessage };
  } });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "failed");
  assert.equal(getAgentDag("default", dag.dag_id)?.nodes[0]?.status, "failed");
  retryAgentDag("default", dag.dag_id, "Retry transient failure");
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "completed");
  const attempts = listAgentRuns("default").filter((run) => run.workflow_run_id === dag.dag_id && run.node_run_id === added.node.node_id).map((run) => run.attempt).sort();
  assert.deepEqual(attempts, [1, 2]);
});

test("Agent DAG recovery requeues descendants skipped by an upstream failure", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const session = createSession({ title: "Dependency recovery", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "dependency-recovery", title: "Dependency recovery", objective: "Recover the complete chain", orchestratorBinding: main, policy: { max_total_agent_runs: 8 }, createdBy: "test" });
  const first = addAgentDagTask({ dag, name: "First", objective: "Fail once", binding: worker, idempotencyKey: "dependency-first" });
  const second = addAgentDagTask({ dag, name: "Second", objective: "Run after First", binding: worker, dependsOn: [first.node.node_id], idempotencyKey: "dependency-second" });
  const third = addAgentDagTask({ dag, name: "Third", objective: "Run after Second", binding: worker, dependsOn: [second.node.node_id], idempotencyKey: "dependency-third" });
  const calls: string[] = [];
  let firstAttempts = 0;
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    const child = getSession(input.sessionId)!;
    const taskId = String(child.metadata.agent_task_id || "");
    calls.push(taskId);
    if (taskId === first.task.task_id && firstAttempts++ === 0) throw new Error("First attempt failed");
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: `${taskId} complete` } }) };
  } });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "failed");
  assert.deepEqual(getAgentDag("default", dag.dag_id)?.nodes.map((node) => node.status), ["failed", "skipped", "skipped"]);
  const recovered = retryAgentDag("default", dag.dag_id, "Retry the complete dependency chain");
  assert.deepEqual(recovered.nodes.map((node) => node.status), ["queued", "queued", "queued"]);
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "completed");
  assert.deepEqual(getAgentDag("default", dag.dag_id)?.nodes.map((node) => node.status), ["completed", "completed", "completed"]);
  assert.deepEqual(calls, [first.task.task_id, first.task.task_id, second.task.task_id, third.task.task_id]);
});

test("manual recovery refuses a rejected Reviewer-only retry when upstream material cannot be revised", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const reviewer = createAgentBindingSnapshot({ agentId: "reviewer-agent" });
  const session = createSession({ title: "No-change review recovery", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "no-change-review-recovery", title: "No-change review recovery", objective: "Do not review unchanged material", orchestratorBinding: main, policy: { require_reviewer: true, max_total_agent_runs: 8 }, createdBy: "test" });
  const work = addAgentDagTask({ dag, name: "Research", objective: "Produce the research result", binding: worker, idempotencyKey: "no-change-work" });
  const review = addAgentDagTask({ dag, name: "Safety review", objective: "Review the research result", binding: reviewer, role: "reviewer", dependsOn: [work.node.node_id], context: { review_task_id: work.task.task_id }, idempotencyKey: "no-change-review" });
  work.node.metadata = { ...work.node.metadata, evidence_mode: "simulated" };
  review.node.metadata.max_auto_rework_rounds = 0;
  saveAgentDag(dag);
  let calls = 0;
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    calls += 1;
    const child = getSession(input.sessionId)!;
    const isReviewer = child.metadata.agent_task_id === review.task.task_id;
    const text = isReviewer
      ? '{"verdict":"rejected","criteria":[{"name":"evidence","passed":false,"detail":"live evidence is missing"}],"issues":["missing live evidence"],"required_revisions":["add live evidence"]}'
      : '{"summary":"simulated research complete"}';
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text } }) };
  } });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "waiting_human");
  assert.equal(calls, 2);
  const runCountBeforeRetry = listAgentRuns("default").filter((run) => run.workflow_run_id === dag.dag_id).length;
  assert.throws(
    () => retryAgentDag("default", dag.dag_id, "Retry rejected review"),
    (error: unknown) => (error as { code?: string }).code === "agent_dag_retry_no_material_change",
  );
  assert.equal(listAgentRuns("default").filter((run) => run.workflow_run_id === dag.dag_id).length, runCountBeforeRetry);
  assert.deepEqual(getAgentDag("default", dag.dag_id)?.nodes.map((node) => node.status), ["completed", "blocked"]);
});

test("simulated research review uses stage-aware acceptance and persists safe high-level progress", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const reviewer = createAgentBindingSnapshot({ agentId: "reviewer-agent" });
  const session = createSession({ title: "Simulated review progress", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "simulated-review-progress", title: "Simulated review progress", objective: "Review a labeled simulation without pretending it is live research", orchestratorBinding: main, policy: { require_reviewer: true, max_total_agent_runs: 8 }, createdBy: "test" });
  const work = addAgentDagTask({ dag, name: "Simulated study", objective: "Produce a clearly labeled simulated market study", binding: worker, idempotencyKey: "simulated-study" });
  const review = addAgentDagTask({ dag, name: "Simulation review", objective: "Review the simulated study at its declared evidence level", binding: reviewer, role: "reviewer", dependsOn: [work.node.node_id], context: { review_task_id: work.task.task_id }, idempotencyKey: "simulation-review" });
  work.node.metadata = { ...work.node.metadata, evidence_mode: "simulated", requires_live_verification: true };
  review.node.metadata = { ...review.node.metadata, evidence_mode: "simulated" };
  saveAgentDag(dag);
  let reviewerPrompt = "";
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    const child = getSession(input.sessionId)!;
    const isReviewer = child.metadata.agent_task_id === review.task.task_id;
    if (isReviewer) reviewerPrompt = String(input.content || "");
    const text = isReviewer
      ? '{"verdict":"accepted","criteria":[{"name":"simulation quality","passed":true,"detail":"coherent and clearly labeled; live follow-up remains"}],"issues":["live verification remains a later stage"],"required_revisions":[]}'
      : '{"summary":"simulated findings","evidence_label":"simulation"}';
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text } }) };
  } });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "completed");
  assert.match(reviewerPrompt, /Evidence stage: simulated research/u);
  assert.match(reviewerPrompt, /Do not reject solely because live web citations/u);
  const runs = listAgentRuns("default").filter((run) => run.workflow_run_id === dag.dag_id && run.node_run_id);
  assert.equal(runs.every((run) => run.input_digest?.length === 64 && run.output_digest?.length === 64), true);
  const progressEvents = runs.flatMap((run) => listAgentRunEvents({ workspaceId: "default", agentRunId: run.agent_run_id, limit: 100 }))
    .filter((event) => event.type === "agent.progress");
  assert.equal(progressEvents.some((event) => event.payload.phase === "collecting_evidence"), true);
  assert.equal(progressEvents.some((event) => event.payload.phase === "reviewing_upstream_evidence"), true);
  assert.equal(progressEvents.some((event) => event.payload.phase === "validating_output"), true);
  assert.equal(getAgentDag("default", dag.dag_id)?.nodes.find((node) => node.node_id === review.node.node_id)?.metadata.evidence_stage_status, "simulation_accepted");
});

test("Agent DAG cancellation preserves completed and skipped task terminals", () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const session = createSession({ title: "Terminal-aware cancellation", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "terminal-aware-cancel", title: "Terminal-aware cancellation", objective: "Cancel only unfinished work", orchestratorBinding: main, createdBy: "test" });
  const completed = addAgentDagTask({ dag, name: "Completed", objective: "Already complete", binding: worker, idempotencyKey: "cancel-completed" });
  const skipped = addAgentDagTask({ dag, name: "Skipped", objective: "Already skipped", binding: worker, dependsOn: [completed.node.node_id], idempotencyKey: "cancel-skipped" });
  const queued = addAgentDagTask({ dag, name: "Queued", objective: "Still pending", binding: worker, dependsOn: [skipped.node.node_id], idempotencyKey: "cancel-queued" });
  completed.task.status = "completed";
  saveAgentTask(completed.task, { fork: true });
  completed.node.status = "completed";
  skipped.task.status = "skipped";
  saveAgentTask(skipped.task);
  skipped.node.status = "skipped";
  dag.status = "running";
  saveAgentDag(dag, { fork: true });

  const cancelled = cancelAgentDag("default", dag.dag_id, "Stop unfinished work");
  assert.equal(cancelled.status, "cancelled");
  assert.deepEqual(cancelled.nodes.map((node) => node.status), ["completed", "skipped", "cancelled"]);
  assert.deepEqual(
    [completed.task.task_id, skipped.task.task_id, queued.task.task_id].map((taskId) => getAgentTask("default", taskId)?.status),
    ["completed", "skipped", "cancelled"],
  );
});

test("Agent DAG automatically retries a transient node failure within its durable policy", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const session = createSession({ title: "Automatic retry", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "automatic-retry", title: "Automatic retry", objective: "Retry transient work", orchestratorBinding: main, createdBy: "test" });
  const added = addAgentDagTask({ dag, name: "Transient worker", objective: "Eventually succeed", binding: worker, retryPolicy: { max_attempts: 2, backoff_seconds: 0 }, idempotencyKey: "automatic-retry-worker" });
  let calls = 0;
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    calls += 1;
    if (calls === 1) throw Object.assign(new Error("Provider connection reset"), { code: "provider_network_error" });
    const child = getSession(input.sessionId)!;
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: "Recovered automatically." } }) };
  } });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "completed");
  assert.equal(calls, 2);
  assert.deepEqual(listAgentRuns("default").filter((run) => run.node_run_id === added.node.node_id).map((run) => run.attempt).sort(), [1, 2]);
  assert.ok(listAgentMessages("default", dag.dag_id).some((message) => message.idempotency_key === `task.auto-retry:${added.node.node_id}:2`));
});

test("Agent DAG reconciles every child Session turn across retries without double counting", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const session = createSession({ title: "Usage reconciliation", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({
    workspaceId: "default",
    sessionId: session.session_id,
    idempotencyKey: "usage-reconciliation",
    title: "Usage reconciliation",
    objective: "Account for every paid Provider turn",
    orchestratorBinding: main,
    createdBy: "test",
  });
  const added = addAgentDagTask({
    dag,
    name: "Retrying worker",
    objective: "Use multiple turns and recover once",
    binding: worker,
    retryPolicy: { max_attempts: 2, backoff_seconds: 0 },
    idempotencyKey: "usage-reconciliation-worker",
  });
  const recordTurn = (childSessionId: string, inputTokens: number, outputTokens: number) => {
    const child = getSession(childSessionId)!;
    const user = createSessionMessage({ session_id: childSessionId, role: "user", kind: "text", content: { text: `Usage turn ${inputTokens}` } });
    const checkpoint = beginTaskCheckpoint({ session: child, sourceUserMessageId: user.message_id });
    updateTaskCheckpointLongTaskRuntime(checkpoint, {
      ...checkpoint.long_task_runtime,
      cumulative_input_tokens: inputTokens,
      cumulative_reported_input_tokens: inputTokens,
      cumulative_output_tokens: outputTokens,
      cumulative_total_tokens: inputTokens + outputTokens,
      input_token_accounting: "reported",
    });
    transitionTaskCheckpoint(getLatestTaskCheckpoint(childSessionId)!, { status: "completed", reason: "turn_completed" });
  };
  let calls = 0;
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    calls += 1;
    if (calls === 1) {
      recordTurn(input.sessionId, 100, 10);
      recordTurn(input.sessionId, 50, 5);
      throw Object.assign(new Error("Provider disconnected after two billed turns"), { code: "provider_network_error" });
    }
    recordTurn(input.sessionId, 200, 20);
    const child = getSession(input.sessionId)!;
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: "Recovered with complete evidence." } }) };
  } });

  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "completed");
  const completed = getAgentDag("default", dag.dag_id)!;
  assert.equal(completed.budget_usage.tokens, 385);
  assert.equal(completed.budget_usage.cost_status, "unavailable");
  assert.equal(completed.budget_usage.estimated_cost_usd, 0);
  const attempts = listAgentRuns("default")
    .filter((run) => run.node_run_id === added.node.node_id)
    .sort((left, right) => left.attempt - right.attempt);
  assert.deepEqual(attempts.map((run) => (run.metadata.usage_summary as { total_tokens?: number } | undefined)?.total_tokens), [165, 220]);

  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "completed");
  assert.equal(getAgentDag("default", dag.dag_id)?.budget_usage.tokens, 385);
});

test("Agent DAG stops automatic retry after max attempts", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const session = createSession({ title: "Retry exhaustion", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "retry-exhaustion", title: "Retry exhaustion", objective: "Stop after policy", orchestratorBinding: main, createdBy: "test" });
  const added = addAgentDagTask({ dag, name: "Failing worker", objective: "Fail twice", binding: worker, retryPolicy: { max_attempts: 2, backoff_seconds: 0 }, idempotencyKey: "retry-exhaustion-worker" });
  let calls = 0;
  const runner = new AgentDagRunner({ turnHandler: async () => {
    calls += 1;
    throw Object.assign(new Error("Temporary upstream failure"), { code: "provider_503" });
  } });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "failed");
  assert.equal(calls, 2);
  assert.equal(getAgentDag("default", dag.dag_id)?.nodes[0]?.status, "failed");
  assert.equal(listAgentRuns("default").filter((run) => run.node_run_id === added.node.node_id).length, 2);
});

test("Agent DAG does not retry deterministic contract failures", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const session = createSession({ title: "Permanent failure", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "permanent-failure", title: "Permanent failure", objective: "Fail closed", orchestratorBinding: main, createdBy: "test" });
  addAgentDagTask({ dag, name: "Invalid output", objective: "Return invalid data", binding: worker, retryPolicy: { max_attempts: 3, backoff_seconds: 0 }, idempotencyKey: "permanent-failure-worker" });
  let calls = 0;
  const runner = new AgentDagRunner({ turnHandler: async () => {
    calls += 1;
    throw Object.assign(new Error("Output contract mismatch"), { code: "agent_contract_validation_failed" });
  } });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "failed");
  assert.equal(calls, 1);
});

test("Agent DAG cancellation interrupts automatic retry backoff", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const session = createSession({ title: "Cancel retry", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "cancel-retry", title: "Cancel retry", objective: "Cancel during wait", orchestratorBinding: main, createdBy: "test" });
  addAgentDagTask({ dag, name: "Waiting retry", objective: "Wait before retry", binding: worker, retryPolicy: { max_attempts: 3, backoff_seconds: 2 }, idempotencyKey: "cancel-retry-worker" });
  let calls = 0;
  const runner = new AgentDagRunner({ turnHandler: async () => {
    calls += 1;
    throw Object.assign(new Error("Network unavailable"), { code: "provider_network_error" });
  } });
  const running = runner.run({ workspaceId: "default", dagId: dag.dag_id });
  while (!getAgentDag("default", dag.dag_id)?.nodes[0]?.metadata.retry_not_before) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  runner.cancel({ workspaceId: "default", dagId: dag.dag_id, reason: "User cancelled during retry backoff." });
  assert.equal((await running).status, "cancelled");
  assert.equal(calls, 1);
});

test("Agent DAG restart recovery preserves retry attempt count and retry window", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const session = createSession({ title: "Persisted retry", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "persisted-retry", title: "Persisted retry", objective: "Resume retry", orchestratorBinding: main, createdBy: "test" });
  const added = addAgentDagTask({ dag, name: "Persisted worker", objective: "Resume at attempt two", binding: worker, retryPolicy: { max_attempts: 2, backoff_seconds: 0 }, idempotencyKey: "persisted-retry-worker" });
  const failedRun = createAgentRun({ workspaceId: "default", kind: "delegation", bindingSnapshot: worker, workflowRunId: dag.dag_id, nodeRunId: added.node.node_id, parentAgentRunId: null, attempt: 1 });
  failedRun.status = "failed";
  failedRun.error_code = "provider_network_error";
  failedRun.error_message = "Connection reset before restart.";
  failedRun.finished_at = new Date().toISOString();
  saveAgentRun(failedRun);
  dag.status = "running";
  dag.budget_usage.agent_runs = 1;
  added.node.status = "queued";
  added.node.metadata = { retry_not_before: new Date(Date.now() + 25).toISOString(), retry_attempts_completed: 1 };
  saveAgentDag(dag);
  recoverInterruptedAgentDags("default");
  let calls = 0;
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    calls += 1;
    const child = getSession(input.sessionId)!;
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: "Resumed once." } }) };
  } });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "completed");
  assert.equal(calls, 1);
  assert.deepEqual(listAgentRuns("default").filter((run) => run.node_run_id === added.node.node_id).map((run) => run.attempt).sort(), [1, 2]);
});

test("Control Plane restart recovery requires explicit abandonment before replaying a receipt-less AgentRun", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const session = createSession({ title: "Restart recovery", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "restart-recovery", title: "Restart recovery", objective: "Resume interrupted node", orchestratorBinding: main, createdBy: "test" });
  const added = addAgentDagTask({ dag, name: "Interrupted", objective: "Resume me", binding: worker, idempotencyKey: "interrupted" });
  dag.status = "running";
  added.node.status = "running";
  added.task.status = "running";
  const interruptedRun = createAgentRun({ workspaceId: "default", kind: "delegation", bindingSnapshot: worker, workflowRunId: dag.dag_id, nodeRunId: added.node.node_id });
  added.task.assigned_agent_run_id = interruptedRun.agent_run_id;
  saveAgentTask(added.task);
  saveAgentDag(dag);
  const recovered = recoverInterruptedAgentDags("default");
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0]?.status, "waiting_human");
  assert.equal(recovered[0]?.nodes[0]?.status, "blocked");
  assert.equal(getAgentTask("default", added.task.task_id)?.assigned_agent_run_id, interruptedRun.agent_run_id);
  const gate = listAgentDagGates("default", dag.dag_id).find((candidate) => candidate.category === "dispatch_receipt");
  assert.equal(gate?.status, "pending");
  resolveAgentDagGate({ workspaceId: "default", gateId: gate!.gate_id, approved: true, response: { decision: "abandon" }, resolvedBy: "test" });
  let calls = 0;
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    calls += 1;
    const child = getSession(input.sessionId)!;
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: "Recovered after explicit abandonment." } }) };
  } });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "completed");
  assert.equal(calls, 1);
  assert.equal(listAgentRuns("default").find((run) => run.agent_run_id === interruptedRun.agent_run_id)?.error_code, "agent_dag_dispatch_receipt_abandoned");
  assert.equal(listAgentRuns("default").filter((run) => run.node_run_id === added.node.node_id && run.status === "completed").length, 1);
});

test("stale AgentRun cleanup cannot replace a durable terminal receipt", () => {
  resetTestRoot();
  configureAgents();
  const binding = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const completed = createAgentRun({ workspaceId: "default", kind: "delegation", bindingSnapshot: binding });
  completed.status = "completed";
  completed.finished_at = new Date().toISOString();
  saveAgentRun(completed);

  const staleFailure = { ...completed, status: "failed" as const, error_code: "late_cleanup" };
  assert.doesNotThrow(() => saveAgentRun(staleFailure, { recovery: true }));
  assert.equal(listAgentRuns("default").find((run) => run.agent_run_id === completed.agent_run_id)?.status, "completed");

  const failed = createAgentRun({ workspaceId: "default", kind: "delegation", bindingSnapshot: binding });
  failed.status = "failed";
  failed.finished_at = new Date().toISOString();
  saveAgentRun(failed);
  const staleCompletion = { ...failed, status: "completed" as const };
  assert.doesNotThrow(() => saveAgentRun(staleCompletion, { recovery: true }));
  assert.equal(listAgentRuns("default").find((run) => run.agent_run_id === failed.agent_run_id)?.status, "failed");
});

test("expired DAG lease is recovered without letting the stale Runner cancel the workflow", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const session = createSession({ title: "Lease loss recovery", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({
    workspaceId: "default",
    sessionId: session.session_id,
    idempotencyKey: "lease-loss-recovery",
    title: "Lease loss recovery",
    objective: "Resume after the execution lease expires",
    orchestratorBinding: main,
    createdBy: "test",
  });
  const added = addAgentDagTask({ dag, name: "Recoverable worker", objective: "Complete after recovery", binding: worker, idempotencyKey: "lease-loss-worker" });
  let calls = 0;
  const turnHandler = async (input: Parameters<NonNullable<ConstructorParameters<typeof AgentDagRunner>[0]["turnHandler"]>>[0]) => {
    calls += 1;
    if (calls === 1) {
      const lease = getAgentDagLease("default", dag.dag_id)!;
      const expiredLease = { ...lease, expires_at: new Date(0).toISOString() };
      const leaseMirror = path.join(AGENT_DAG_LEASES_DIR, "default", `${encodeURIComponent(dag.dag_id)}.json`);
      fs.writeFileSync(leaseMirror, `${JSON.stringify(expiredLease, null, 2)}\n`, "utf8");
      const coordinator = openRelationalDatabase(path.join(AGENT_DAG_LEASES_DIR, ".lease-coordination.sqlite3"));
      try {
        coordinator.prepare("UPDATE agent_dag_file_leases SET lease_json=? WHERE workspace_id=? AND dag_id=?")
          .run(JSON.stringify(expiredLease), "default", dag.dag_id);
      } finally {
        coordinator.close();
      }
      const recovered = recoverInterruptedAgentDags("default");
      assert.equal(recovered[0]?.status, "waiting_human");
    }
    const child = getSession(input.sessionId)!;
    return {
      session: child,
      assistantMessage: createSessionMessage({
        session_id: child.session_id,
        role: "orchestrator",
        kind: "text",
        content: { text: calls === 1 ? "Stale result." : "Recovered result." },
      }),
    };
  };
  const runner = new AgentDagRunner({ ownerId: "lease-loss-runner", leaseTtlMs: 30_000, turnHandler });

  const interrupted = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(interrupted.lease_lost, true);
  assert.equal(calls, 1, "The test must expire an already-dispatched Runner lease.");
  assert.equal(getAgentDag("default", dag.dag_id)?.status, "waiting_human");
  assert.equal(getAgentDag("default", dag.dag_id)?.nodes[0]?.status, "blocked");
  const interruptedRun = listAgentRuns("default").find((run) => run.node_run_id === added.node.node_id);
  assert.equal(interruptedRun?.status, "running", "The stale owner must not overwrite recovery's receipt-review checkpoint.");
  const gate = listAgentDagGates("default", dag.dag_id).find((candidate) => candidate.category === "dispatch_receipt");
  assert.equal(gate?.status, "pending");
  resolveAgentDagGate({ workspaceId: "default", gateId: gate!.gate_id, approved: true, response: { decision: "abandon" }, resolvedBy: "test" });

  const resumedRunner = new AgentDagRunner({ ownerId: "lease-recovery-runner", leaseTtlMs: 5_000, turnHandler });
  const resumed = await resumedRunner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.equal(resumed.status, "completed");
  assert.equal(calls, 2);
  assert.equal(getAgentDag("default", dag.dag_id)?.nodes[0]?.status, "completed");
});

test("Agent DAG cancellation aborts running work and cascades to child DAGs", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const session = createSession({ title: "Cancellation", provider_connection_id: main.provider_connection_id, model: main.model });
  const parent = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "cancel-parent", title: "Parent", objective: "Cancel work", orchestratorBinding: main, policy: { max_delegation_depth: 2 }, createdBy: "test" });
  addAgentDagTask({ dag: parent, name: "Long worker", objective: "Wait", binding: worker, idempotencyKey: "long-worker" });
  const childSession = createSession({ title: "Cancellation child", provider_connection_id: main.provider_connection_id, model: main.model });
  const child = createAgentDag({ workspaceId: "default", sessionId: childSession.session_id, idempotencyKey: "cancel-child", title: "Child", objective: "Child work", orchestratorBinding: main, parentDagId: parent.dag_id, delegationDepth: 1, policy: { max_delegation_depth: 2 }, createdBy: "test" });
  addAgentDagTask({ dag: child, name: "Child worker", objective: "Wait", binding: worker, idempotencyKey: "child-worker" });
  let starts = 0;
  let started!: () => void;
  const startedPromise = new Promise<void>((resolve) => { started = resolve; });
  const turnHandler: ConstructorParameters<typeof AgentDagRunner>[0]["turnHandler"] = async (input) => {
    if (++starts === 2) started();
    await new Promise<void>((resolve, reject) => {
      input.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { code: "ABORT_ERR" })), { once: true });
    });
    throw new Error("unreachable");
  };
  const parentRunner = new AgentDagRunner({ turnHandler });
  const childRunner = new AgentDagRunner({ turnHandler });
  const running = parentRunner.run({ workspaceId: "default", dagId: parent.dag_id });
  const childRunning = childRunner.run({ workspaceId: "default", dagId: child.dag_id });
  await startedPromise;
  parentRunner.cancel({ workspaceId: "default", dagId: parent.dag_id, reason: "User cancelled." });
  assert.equal((await running).status, "cancelled");
  assert.equal((await childRunning).status, "cancelled");
  assert.equal(getAgentDag("default", child.dag_id)?.status, "cancelled");
  assert.equal(listAgentRuns("default").find((run) => run.workflow_run_id === parent.dag_id)?.status, "cancelled");
});

test("Agent DAG cancellation respects a parent policy that retains a running child DAG", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const session = createSession({ title: "Retain child", provider_connection_id: main.provider_connection_id, model: main.model });
  const parent = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "retain-child-parent", title: "Parent", objective: "Retain child work", orchestratorBinding: main, policy: { cancel_children_on_parent_cancel: false, max_delegation_depth: 2 }, createdBy: "test" });
  addAgentDagTask({ dag: parent, name: "Parent worker", objective: "Wait", binding: worker, idempotencyKey: "retain-parent-worker" });
  const childSession = createSession({ title: "Retained child", provider_connection_id: main.provider_connection_id, model: main.model });
  const child = createAgentDag({ workspaceId: "default", sessionId: childSession.session_id, idempotencyKey: "retain-child", title: "Child", objective: "Continue independently", orchestratorBinding: main, parentDagId: parent.dag_id, delegationDepth: 1, policy: { max_delegation_depth: 2 }, createdBy: "test" });
  addAgentDagTask({ dag: child, name: "Child worker", objective: "Wait", binding: worker, idempotencyKey: "retain-child-worker" });
  let starts = 0;
  let started!: () => void;
  const startedPromise = new Promise<void>((resolve) => { started = resolve; });
  const turnHandler: ConstructorParameters<typeof AgentDagRunner>[0]["turnHandler"] = async (input) => {
    if (++starts === 2) started();
    const signal = input.signal;
    await new Promise<void>((resolve, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true }));
    throw new Error("unreachable");
  };
  const parentRunner = new AgentDagRunner({ turnHandler });
  const childRunner = new AgentDagRunner({ turnHandler });
  const parentRunning = parentRunner.run({ workspaceId: "default", dagId: parent.dag_id });
  const childRunning = childRunner.run({ workspaceId: "default", dagId: child.dag_id });
  await startedPromise;

  parentRunner.cancel({ workspaceId: "default", dagId: parent.dag_id, reason: "Parent stopped." });
  assert.equal((await parentRunning).status, "cancelled");
  assert.equal(getAgentDag("default", parent.dag_id)?.status, "cancelled");
  assert.equal(getAgentDag("default", child.dag_id)?.status, "running");
  childRunner.cancel({ workspaceId: "default", dagId: child.dag_id, reason: "Test cleanup." });
  assert.equal((await childRunning).status, "cancelled");
});

test("Agent DAG cancellation requested outside the owner process is applied by the lease owner heartbeat", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const session = createSession({ title: "Cross owner cancel", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "cross-owner-cancel", title: "Cross owner cancel", objective: "Stop remotely", orchestratorBinding: main, createdBy: "test" });
  addAgentDagTask({ dag, name: "Long worker", objective: "Wait", binding: worker, idempotencyKey: "cross-owner-long-worker" });
  const child = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "cross-owner-child", title: "Cross owner child", objective: "Stop remotely with parent", orchestratorBinding: main, parentDagId: dag.dag_id, delegationDepth: 1, policy: { max_delegation_depth: 2 }, createdBy: "test" });
  const childLease = acquireAgentDagLease({ workspaceId: "default", dagId: child.dag_id, ownerId: "remote-child-owner", ttlMs: 3_000 });
  assert.ok(childLease);
  child.status = "ready";
  saveAgentDag(child);
  child.status = "running";
  saveAgentDag(child, { fence: { lease_id: childLease.lease_id, fencing_token: childLease.fencing_token } });
  let started!: () => void;
  const startedPromise = new Promise<void>((resolve) => { started = resolve; });
  const owner = new AgentDagRunner({
    ownerId: "cancel-owner",
    // The heartbeat renews at TTL/3, so a short TTL leaves little margin. Under
    // full-suite load a missed renewal makes the lease-lost branch win the race
    // against the cancellation branch, which is not what this test asserts.
    leaseTtlMs: 3_000,
    turnHandler: async (input) => {
      started();
      await new Promise<void>((resolve, reject) => {
        input.signal?.addEventListener("abort", () => reject(input.signal?.reason), { once: true });
      });
      throw new Error("unreachable");
    },
  });
  const running = owner.run({ workspaceId: "default", dagId: dag.dag_id });
  await startedPromise;
  cancelAgentDag("default", dag.dag_id, "Remote user cancellation.");
  assert.equal(getAgentDag("default", dag.dag_id)?.status, "running");
  assert.ok(getAgentDagLease("default", dag.dag_id)?.cancel_requested_at);
  assert.equal(getAgentDag("default", child.dag_id)?.status, "running");
  assert.ok(getAgentDagLease("default", child.dag_id)?.cancel_requested_at);
  assert.equal((await running).status, "cancelled");
  assert.equal(getAgentDag("default", dag.dag_id)?.status, "cancelled");
});

test("Agent DAG remaining runtime bounds a newly started node below its own task budget", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const session = createSession({ title: "DAG deadline", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "dag-deadline", title: "DAG deadline", objective: "Respect remaining runtime", orchestratorBinding: main, policy: { max_runtime_seconds: 60 }, createdBy: "test" });
  addAgentDagTask({ dag, name: "Bounded worker", objective: "Wait for deadline", binding: worker, maxRuntimeSeconds: 300, idempotencyKey: "dag-deadline-worker" });
  dag.budget_usage.runtime_seconds = 59;
  saveAgentDag(dag);
  const startedAt = Date.now();
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    await new Promise<void>((resolve, reject) => {
      input.signal?.addEventListener("abort", () => reject(input.signal?.reason), { once: true });
    });
    throw new Error("unreachable");
  } });
  await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.ok(Date.now() - startedAt < 5_000, "the node must use the remaining DAG deadline, not its 300 second budget");
  assert.ok(getAgentDag("default", dag.dag_id)!.budget_usage.runtime_seconds >= 60);
});

test("Agent DAG timeout exits even when a Sub Agent ignores AbortSignal", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const session = createSession({ title: "Non-cooperative timeout", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "non-cooperative-timeout", title: "Non-cooperative timeout", objective: "Bound a stuck child", orchestratorBinding: main, policy: { max_runtime_seconds: 5 }, createdBy: "test" });
  const added = addAgentDagTask({ dag, name: "Stuck worker", objective: "Never return", binding: worker, maxRuntimeSeconds: 1, idempotencyKey: "non-cooperative-timeout-worker" });
  // Public task creation enforces a production-safe minimum. Tighten only the
  // persisted fixture so this regression remains fast while exercising the
  // same Runner timeout path.
  added.task.budget.max_runtime_seconds = 1;
  saveAgentTask(added.task);
  const startedAt = Date.now();
  const runner = new AgentDagRunner({
    turnHandler: async () => new Promise(() => {}),
  });

  const result = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  assert.ok(Date.now() - startedAt < 4_000, "the Runner must not wait forever for an adapter that ignores abort");
  assert.equal(result.status, "failed");
  assert.equal(getAgentDag("default", dag.dag_id)?.nodes[0]?.status, "failed");
  const run = listAgentRuns("default").find((candidate) => candidate.node_run_id === added.node.node_id);
  assert.equal(run?.status, "failed");
  assert.equal(run?.error_code, "agent_task_timeout");
});

test("Agent DAG pause preserves active work as a resumable frontier", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const session = createSession({ title: "Pause and resume", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "pause-resume", title: "Pause and resume", objective: "Preserve work", orchestratorBinding: main, createdBy: "test" });
  const added = addAgentDagTask({ dag, name: "Interruptible worker", objective: "Wait, then complete after resume", binding: worker, idempotencyKey: "pause-resume-worker" });
  let calls = 0;
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    calls += 1;
    if (calls === 1) {
      markStarted();
      await new Promise<void>((_resolve, reject) => {
        input.signal?.addEventListener("abort", () => reject(input.signal?.reason), { once: true });
      });
    }
    const child = getSession(input.sessionId)!;
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: "Completed after resume." } }) };
  } });

  const firstRun = runner.run({ workspaceId: "default", dagId: dag.dag_id });
  await started;
  const paused = runner.pause({ workspaceId: "default", dagId: dag.dag_id, reason: "User pressed Stop." });
  assert.equal(paused.status, "paused");
  assert.equal((await firstRun).status, "paused");
  assert.equal(getAgentDag("default", dag.dag_id)?.nodes[0]?.status, "queued");
  assert.equal(getAgentTask("default", added.task.task_id)?.status, "queued");
  assert.notEqual(listAgentRuns("default").find((run) => run.node_run_id === added.node.node_id)?.status, "cancelled");
  assert.ok(listAgentDagEvents({ workspaceId: "default", dagId: dag.dag_id }).some((event) => event.type === "run.paused"));

  runner.resume({ workspaceId: "default", dagId: dag.dag_id, reason: "User continued." });
  for (let attempt = 0; attempt < 100 && getAgentDag("default", dag.dag_id)?.status !== "completed"; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(getAgentDag("default", dag.dag_id)?.status, "completed");
  assert.equal(calls, 2);
  assert.ok(listAgentDagEvents({ workspaceId: "default", dagId: dag.dag_id }).some((event) => event.type === "run.resumed"));
});

test("Reviewer rejection leaves the DAG waiting for recovery and rejects worker evidence", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const reviewer = createAgentBindingSnapshot({ agentId: "reviewer-agent" });
  const session = createSession({ title: "Review rejection", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "reject-dag", title: "Reject DAG", objective: "Require independent acceptance", orchestratorBinding: main, policy: { require_reviewer: true, max_delegation_depth: 2 }, createdBy: "test" });
  const work = addAgentDagTask({ dag, name: "Worker", objective: "Produce result", binding: worker, idempotencyKey: "reject-worker" });
  addAgentDagTask({ dag, name: "Reviewer", objective: "Review result", binding: reviewer, role: "reviewer", dependsOn: [work.node.node_id], context: { review_task_id: work.task.task_id }, idempotencyKey: "reject-reviewer" });
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    const child = getSession(input.sessionId)!;
    const review = child.metadata.agent_task_id !== work.task.task_id;
    const assistantMessage = createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: review ? '{"verdict":"rejected","criteria":[{"name":"evidence","passed":false,"detail":"Evidence is incomplete."}],"issues":["missing evidence"],"required_revisions":["add evidence"]}' : "Worker result." } });
    return { session: child, assistantMessage };
  } });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "waiting_human");
  assert.equal(listAgentResults(work.task.task_id)[0]?.verification.status, "rejected");
});

test("Reviewer writes its verdict to the pinned result it inspected, not a later result", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const reviewer = createAgentBindingSnapshot({ agentId: "reviewer-agent" });
  const session = createSession({ title: "Pinned reviewer target", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "pinned-review-target", title: "Pinned reviewer target", objective: "Review one immutable result", orchestratorBinding: main, policy: { require_reviewer: true }, createdBy: "test" });
  const work = addAgentDagTask({ dag, name: "Worker", objective: "Produce the first result", binding: worker, idempotencyKey: "pinned-review-worker" });
  const review = addAgentDagTask({ dag, name: "Reviewer", objective: "Review the worker result", binding: reviewer, role: "reviewer", dependsOn: [work.node.node_id], context: { review_task_id: work.task.task_id }, idempotencyKey: "pinned-review-reviewer" });
  let inspectedResultId = "";
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    const child = getSession(input.sessionId)!;
    if (child.metadata.agent_task_id === review.task.task_id) {
      inspectedResultId = /"result_id":\s*"([^"]+)"/u.exec(String(input.content || ""))?.[1] || "";
      saveAgentResult({
        task_id: work.task.task_id,
        agent_run_id: "late-worker-result",
        producer_node_id: work.node.node_id,
        producer_task_id: work.task.task_id,
        status: "completed",
        summary: "A later result that the Reviewer did not inspect.",
        output: { version: "late" },
        artifact_refs: [],
        verification: { status: "unverified", reviewer_agent_run_id: null, evidence: {} },
        error_code: null,
      });
      return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: '{"verdict":"accepted","criteria":[{"name":"result","passed":true,"detail":"checked"}],"issues":[],"required_revisions":[]}' } }) };
    }
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: '{"version":"original"}' } }) };
  } });

  await runner.run({ workspaceId: "default", dagId: dag.dag_id });
  const results = listAgentResults(work.task.task_id);
  const inspected = results.find((result) => result.result_id === inspectedResultId)!;
  const later = results.find((result) => result.agent_run_id === "late-worker-result")!;
  const reviewerResult = listAgentResults(review.task.task_id).at(-1)!;
  assert.ok(inspectedResultId);
  assert.equal(inspected.verification.status, "verified");
  assert.equal(later.verification.status, "unverified");
  assert.deepEqual((reviewerResult.verification.evidence.review_input as { result_ids?: string[] }).result_ids, [inspectedResultId]);
  assert.equal(typeof (reviewerResult.verification.evidence.review_input as { digest?: unknown }).digest, "string");
});

test("Reviewer rejection cannot route a model-defined success outcome or complete an optional-review DAG", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const reviewer = createAgentBindingSnapshot({ agentId: "reviewer-agent" });
  const session = createSession({ title: "Truthful review routing", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "truthful-review-routing", title: "Truthful review routing", objective: "Do not advance after rejection", orchestratorBinding: main, policy: { require_reviewer: false, max_delegation_depth: 2 }, createdBy: "test" });
  const work = addAgentDagTask({ dag, name: "Worker", objective: "Produce result", binding: worker, idempotencyKey: "truthful-review-worker" });
  const review = addAgentDagTask({ dag, name: "Reviewer", objective: "Review result", binding: reviewer, role: "reviewer", dependsOn: [work.node.node_id], context: { review_task_id: work.task.task_id }, expectedOutput: { outcome: "string" }, idempotencyKey: "truthful-review-reviewer" });
  const publish = addAgentDagTask({ dag, name: "Publish", objective: "Publish only accepted work", binding: worker, dependsOn: [review.node.node_id], idempotencyKey: "truthful-review-publish" });
  review.node.metadata = { ...review.node.metadata, max_auto_rework_rounds: 0, outcome_path: "outcome" };
  dag.edges = [
    { edge_id: "work-review", from_node_id: work.node.node_id, from_port: "success", to_node_id: review.node.node_id, to_port: "input", condition: null, label: null, priority: 0, metadata: {} },
    { edge_id: "review-publish", from_node_id: review.node.node_id, from_port: "success", to_node_id: publish.node.node_id, to_port: "input", condition: null, label: null, priority: 0, metadata: {} },
  ];
  saveAgentDag(dag);
  let publishCalls = 0;
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    const child = getSession(input.sessionId)!;
    const taskId = String(child.metadata.agent_task_id || "");
    if (taskId === publish.task.task_id) publishCalls += 1;
    const text = taskId === review.task.task_id
      ? '{"outcome":"success","verdict":"rejected","criteria":[{"name":"evidence","passed":false,"detail":"Evidence is incomplete."}],"issues":["missing evidence"],"required_revisions":["add evidence"]}'
      : "Worker result.";
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text } }) };
  } });

  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "waiting_human");
  const saved = getAgentDag("default", dag.dag_id)!;
  assert.equal(saved.nodes.find((node) => node.node_id === review.node.node_id)?.status, "blocked");
  assert.equal(saved.nodes.find((node) => node.node_id === review.node.node_id)?.metadata.block_routed, undefined);
  assert.equal(saved.nodes.find((node) => node.node_id === publish.node.node_id)?.status, "queued");
  assert.equal(publishCalls, 0);
});

test("Assisted DAG automatically repairs one rejected result against the execution contract", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const reviewer = createAgentBindingSnapshot({ agentId: "reviewer-agent" });
  const session = createSession({ title: "Review repair", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "repair-dag", title: "Repair DAG", objective: "Repair until accepted", orchestratorBinding: main, policy: { require_reviewer: true, max_delegation_depth: 2 }, createdBy: "test" });
  const work = addAgentDagTask({ dag, name: "Worker", objective: "Produce result", binding: worker, acceptanceCriteria: ["The answer contains verified evidence."], verificationSteps: ["Inspect the evidence field."], idempotencyKey: "repair-worker" });
  const review = addAgentDagTask({ dag, name: "Reviewer", objective: "Review result", binding: reviewer, role: "reviewer", dependsOn: [work.node.node_id], context: { review_task_id: work.task.task_id }, idempotencyKey: "repair-reviewer" });
  let workerCalls = 0;
  let reviewerCalls = 0;
  let repairPrompt = "";
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    const child = getSession(input.sessionId)!;
    const isReviewer = child.metadata.agent_task_id === review.task.task_id;
    if (isReviewer) reviewerCalls += 1;
    else {
      workerCalls += 1;
      if (workerCalls === 2) repairPrompt = String(input.content || "");
    }
    const text = isReviewer
      ? reviewerCalls === 1
        ? '{"verdict":"rejected","criteria":[{"name":"evidence","passed":false,"detail":"missing"}],"issues":["missing evidence"],"required_revisions":["add evidence"]}'
        : '{"verdict":"accepted","criteria":[{"name":"evidence","passed":true,"detail":"present"}],"issues":[],"required_revisions":[]}'
      : workerCalls === 1 ? '{"answer":"draft"}' : '{"answer":"repaired","evidence":"checked"}';
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text } }) };
  } });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "completed");
  assert.equal(workerCalls, 2);
  assert.equal(reviewerCalls, 2);
  assert.match(repairPrompt, /Reviewer feedback from the previous attempt/u);
  assert.match(repairPrompt, /add evidence/u);
  assert.ok(listAgentMessages("default", dag.dag_id).some((message) => message.message_type === "task.steer"));
  assert.equal(listAgentResults(work.task.task_id).at(-1)?.verification.status, "verified");
});

test("Reviewer rework projects feedback across the reviewed node's executable upstream graph", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const reviewer = createAgentBindingSnapshot({ agentId: "reviewer-agent" });
  const session = createSession({ title: "Graph-wide review repair", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "graph-review-repair", title: "Graph review repair", objective: "Repair frontend and backend contract drift", orchestratorBinding: main, policy: { require_reviewer: true, max_total_agent_runs: 16 }, createdBy: "test" });
  const product = addAgentDagTask({ dag, name: "Product", objective: "Define the shared API contract", binding: worker, idempotencyKey: "graph-product" });
  const frontend = addAgentDagTask({ dag, name: "Frontend", objective: "Implement the client contract", binding: worker, dependsOn: [product.node.node_id], idempotencyKey: "graph-frontend" });
  const backend = addAgentDagTask({ dag, name: "Backend", objective: "Implement the service contract", binding: worker, dependsOn: [product.node.node_id], idempotencyKey: "graph-backend" });
  const tester = addAgentDagTask({ dag, name: "Tester", objective: "Run integration verification", binding: worker, dependsOn: [frontend.node.node_id, backend.node.node_id], joinPolicy: "all", idempotencyKey: "graph-tester" });
  const review = addAgentDagTask({ dag, name: "Reviewer", objective: "Review the integrated result", binding: reviewer, role: "reviewer", dependsOn: [tester.node.node_id], context: { review_task_id: tester.task.task_id }, idempotencyKey: "graph-reviewer" });
  const calls = new Map<string, number>();
  const revisionPrompts = new Map<string, string>();
  let reviewCalls = 0;
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    const child = getSession(input.sessionId)!;
    const taskId = String(child.metadata.agent_task_id || "");
    calls.set(taskId, (calls.get(taskId) || 0) + 1);
    if ((calls.get(taskId) || 0) === 2) revisionPrompts.set(taskId, String(input.content || ""));
    const isReviewer = taskId === review.task.task_id;
    if (isReviewer) reviewCalls += 1;
    const text = isReviewer
      ? reviewCalls === 1
        ? '{"verdict":"rejected","criteria":[{"name":"shared contract","passed":false,"detail":"frontend and backend disagree"}],"issues":["API schema drift"],"required_revisions":["align frontend and backend status fields"]}'
        : '{"verdict":"accepted","criteria":[{"name":"shared contract","passed":true,"detail":"aligned and tested"}],"issues":[],"required_revisions":[]}'
      : JSON.stringify({ task_id: taskId, complete: true });
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text } }) };
  } });
  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "completed");
  for (const taskId of [product.task.task_id, frontend.task.task_id, backend.task.task_id, tester.task.task_id]) {
    assert.equal(calls.get(taskId), 2);
    assert.match(revisionPrompts.get(taskId) || "", /align frontend and backend status fields/u);
  }
  assert.equal(reviewCalls, 2);
  assert.equal(listAgentMessages("default", dag.dag_id).filter((message) => message.message_type === "task.steer").length, 4);
});

test("automatic reviewer rework rebinds a downstream join to the revised result", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const reviewer = createAgentBindingSnapshot({ agentId: "reviewer-agent" });
  const session = createSession({ title: "Rebind revised join", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "rebind-revision", title: "Rebind revised join", objective: "Review a revised dependency", orchestratorBinding: main, policy: { require_reviewer: true, max_total_agent_runs: 12 }, createdBy: "test" });
  const source = addAgentDagTask({ dag, name: "Source", objective: "Produce a versioned result", binding: worker, idempotencyKey: "rebind-source" });
  const join = addAgentDagTask({ dag, name: "Join", objective: "Summarize the source result", binding: worker, dependsOn: [source.node.node_id], joinPolicy: "all", idempotencyKey: "rebind-join" });
  const review = addAgentDagTask({ dag, name: "Review", objective: "Reject once", binding: reviewer, role: "reviewer", dependsOn: [join.node.node_id], context: { review_task_id: join.task.task_id }, idempotencyKey: "rebind-review" });
  let sourceCalls = 0;
  let reviewerCalls = 0;
  let secondJoinPrompt = "";
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    const child = getSession(input.sessionId)!;
    const taskId = String(child.metadata.agent_task_id || "");
    let text = "{}";
    if (taskId === source.task.task_id) text = JSON.stringify({ version: ++sourceCalls });
    else if (taskId === join.task.task_id) {
      if (sourceCalls === 2) secondJoinPrompt = String(input.content || "");
      text = JSON.stringify({ joined: sourceCalls });
    } else if (taskId === review.task.task_id) {
      reviewerCalls += 1;
      text = reviewerCalls === 1
        ? '{"verdict":"rejected","criteria":[{"name":"revision","passed":false,"detail":"revise source"}],"issues":["stale source"],"required_revisions":["revise source"]}'
        : '{"verdict":"accepted","criteria":[{"name":"revision","passed":true,"detail":"revised"}],"issues":[],"required_revisions":[]}';
    }
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text } }) };
  } });

  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "completed");
  assert.equal(sourceCalls, 2);
  assert.equal(reviewerCalls, 2);
  assert.match(secondJoinPrompt, /"version":2/u);
  assert.doesNotMatch(secondJoinPrompt, /"version":1/u);
  const binding = getAgentDag("default", dag.dag_id)?.nodes.find((node) => node.node_id === join.node.node_id)?.metadata.dependency_result_bindings as Record<string, { result_id: string; state_revision: number | null }>;
  const revised = listAgentResults(source.task.task_id).at(-1)!;
  assert.equal(binding[source.node.node_id]?.result_id, revised.result_id);
  assert.equal(binding[source.node.node_id]?.state_revision, revised.state_revision);
  const completedDag = getAgentDag("default", dag.dag_id)!;
  const reviewerNode = completedDag.nodes.find((node) => node.node_id === review.node.node_id)!;
  const reviewBindings = reviewerNode.metadata.review_result_bindings as Record<string, { result_id: string }>;
  const revisedJoinResult = listAgentResults(join.task.task_id).at(-1)!;
  assert.equal(reviewBindings[join.task.task_id]?.result_id, revisedJoinResult.result_id, "Reviewer must inspect the revised upstream result after rework");
  assert.equal(revisedJoinResult.verification.status, "verified", "Reviewer acceptance must verify the latest upstream result");
});

test("Reviewer rework rebinds every revised parallel target before accepting the DAG", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const reviewer = createAgentBindingSnapshot({ agentId: "reviewer-agent" });
  const session = createSession({ title: "Parallel review rebind", provider_connection_id: main.provider_connection_id, model: main.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "parallel-review-rebind", title: "Parallel review rebind", objective: "Review two revised branches", orchestratorBinding: main, policy: { require_reviewer: true, max_total_agent_runs: 12 }, createdBy: "test" });
  const workerA = addAgentDagTask({ dag, name: "Worker A", objective: "Produce branch A", binding: worker, idempotencyKey: "parallel-review-worker-a" });
  const workerB = addAgentDagTask({ dag, name: "Worker B", objective: "Produce branch B", binding: worker, idempotencyKey: "parallel-review-worker-b" });
  const review = addAgentDagTask({
    dag,
    name: "Reviewer",
    objective: "Reject once, then accept both revised branches",
    binding: reviewer,
    role: "reviewer",
    dependsOn: [workerA.node.node_id, workerB.node.node_id],
    context: { review_task_ids: [workerA.task.task_id, workerB.task.task_id] },
    idempotencyKey: "parallel-review-reviewer",
  });
  const calls = new Map<string, number>();
  let reviewerCalls = 0;
  const runner = new AgentDagRunner({ turnHandler: async (input) => {
    const child = getSession(input.sessionId)!;
    const taskId = String(child.metadata.agent_task_id || "");
    calls.set(taskId, (calls.get(taskId) || 0) + 1);
    const isReviewer = taskId === review.task.task_id;
    if (isReviewer) reviewerCalls += 1;
    const text = isReviewer
      ? reviewerCalls === 1
        ? '{"verdict":"rejected","criteria":[{"name":"branches","passed":false,"detail":"revise both"}],"issues":["revise both branches"],"required_revisions":["rerun A and B"]}'
        : '{"verdict":"accepted","criteria":[{"name":"branches","passed":true,"detail":"both revised"}],"issues":[],"required_revisions":[]}'
      : JSON.stringify({ task_id: taskId, attempt: calls.get(taskId) });
    return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text } }) };
  } });

  assert.equal((await runner.run({ workspaceId: "default", dagId: dag.dag_id })).status, "completed");
  assert.equal(calls.get(workerA.task.task_id), 2);
  assert.equal(calls.get(workerB.task.task_id), 2);
  assert.equal(reviewerCalls, 2);
  const completedDag = getAgentDag("default", dag.dag_id)!;
  const reviewerNode = completedDag.nodes.find((node) => node.node_id === review.node.node_id)!;
  const bindings = reviewerNode.metadata.review_result_bindings as Record<string, { result_id: string }>;
  for (const target of [workerA, workerB]) {
    const latest = listAgentResults(target.task.task_id).at(-1)!;
    assert.equal(bindings[target.task.task_id]?.result_id, latest.result_id);
    assert.equal(latest.verification.status, "verified");
  }
});

test("Agent Team and DAG APIs persist protocol state and expose retry recovery", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const worker = createAgentBindingSnapshot({ agentId: "worker-agent" });
  const session = authorizeDagSession(createSession({ title: "API DAG", provider_connection_id: main.provider_connection_id, model: main.model }), "Create a DAG Workflow to exercise the API.");
  const server = await startTestServer();
  try {
    const proposed = await executeConversationTool({ session, call: { id: "api-dag-proposal", name: "dag_propose", arguments: { title: "API DAG", objective: "Exercise API", idempotency_key: "api-dag", nodes: [{ node_id: "api-worker", name: "API worker", kind: "agent_task", objective: "Fail then recover", agent_id: "worker-agent", role: "worker", depends_on: [] }] } } });
    assert.equal(proposed.is_error, false, JSON.stringify(proposed.content));
    const proposalId = String((proposed.content.proposal as { proposal_id?: string })?.proposal_id || "");
    const confirmed = await postJson(`${server.baseUrl}/api/sessions/${session.session_id}/dag-proposals/${proposalId}/confirm`, { confirmed_by: "test" });
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
    const dagId = String(confirmed.body.proposal.compiled_agent_dag_id);
    const dag = getAgentDag("default", dagId)!;
    dag.status = "failed";
    dag.nodes[0]!.status = "failed";
    const task = getAgentTask("default", dag.nodes[0]!.task_id)!;
    task.status = "failed";
    saveAgentTask(task);
    saveAgentDag(dag);
    const retried = await postJson(`${server.baseUrl}/api/agent-dags/${dagId}/retry`, { reason: "API recovery" });
    assert.equal(retried.status, 200);
    assert.equal(retried.body.status, "ready");
    const detail = await getJson(`${server.baseUrl}/api/agent-dags/${dagId}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.tasks[0].status, "queued");
    assert.ok(detail.body.messages.some((message: { message_type: string }) => message.message_type === "task.progress"));
    assert.equal(worker.agent_role, "worker");
  } finally {
    await server.close();
  }
});

test("Agent DAG Gate API exposes pending approval and auto-resumes the durable graph", async () => {
  resetTestRoot();
  configureAgents();
  const main = createAgentBindingSnapshot({ agentId: "default-agent" });
  const session = authorizeDagSession(createSession({ title: "Gate API", provider_connection_id: main.provider_connection_id, model: main.model }), "Create a DAG Workflow that requires approval.");
  const providerFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    const responseContent = "The approved workflow completed successfully.";
    if (body.stream === true) {
      return new Response([
        `data: ${JSON.stringify({ model: "orchestration-model", choices: [{ delta: { content: responseContent }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 8 } })}\n\n`,
        "data: [DONE]\n\n",
      ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    return new Response(JSON.stringify({
      id: "chatcmpl_agent_dag_gate",
      model: "orchestration-model",
      choices: [{ index: 0, message: { role: "assistant", content: responseContent }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 8 },
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const server = await startTestServer({ conversation: { fetchImpl: providerFetch } });
  try {
    const proposed = await executeConversationTool({ session, call: { id: "gate-api-proposal", name: "dag_propose", arguments: {
      title: "Gate API",
      objective: "Require approval",
      idempotency_key: "gate-api",
      state_schema: {
        type: "object",
        properties: { approval: { type: "object" } },
        additionalProperties: false,
      },
      nodes: [{
        node_id: "gate-api-node",
        name: "Approval",
        objective: "Approve API flow",
        kind: "human_gate",
        depends_on: [],
        state_output: [{ source_path: "$", target_path: "approval", reducer: "replace" }],
        human_gate: { gate_type: "approval", prompt: "Approve API flow?", input_schema: {}, auto_resume: true },
      }],
    } } });
    assert.equal(proposed.is_error, false, JSON.stringify(proposed.content));
    const proposalId = String((proposed.content.proposal as { proposal_id?: string })?.proposal_id || "");
    const confirmed = await postJson(`${server.baseUrl}/api/sessions/${session.session_id}/dag-proposals/${proposalId}/confirm`, { confirmed_by: "test" });
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
    const dagId = String(confirmed.body.proposal.compiled_agent_dag_id);
    const waiting = await postJson(`${server.baseUrl}/api/agent-dags/${dagId}/run`, {});
    assert.equal(waiting.status, 202);
    assert.equal(waiting.body.status, "queued");
    const waitingDeadline = Date.now() + 2_000;
    while (getAgentDag("default", dagId)?.status !== "waiting_human") {
      if (Date.now() > waitingDeadline) throw new Error("Gate DAG did not reach its durable Human Gate.");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const waitingActivity = listSessionMessages(session.session_id).find((message) =>
      message.kind === "agent_activity" && message.content.agent_dag_id === dagId && message.content.event === "waiting_human"
    );
    assert.ok(waitingActivity, "Human Gate must publish its waiting lifecycle activity.");
    assert.equal(
      listSessionMessages(session.session_id).filter((message) => message.content.orchestration_summary === true).length,
      0,
      "A Human Gate pause must not create a terminal Main Agent summary.",
    );
    const gates = await getJson(`${server.baseUrl}/api/agent-dags/${dagId}/gates`);
    assert.equal(gates.body.items.length, 1);
    const gateId = String(gates.body.items[0].gate_id);
    const resolved = await postJson(`${server.baseUrl}/api/agent-dags/${dagId}/gates/${gateId}/resolve`, { approved: true, response: { approved: true } });
    assert.equal(resolved.status, 200, JSON.stringify(resolved.body));
    const deadline = Date.now() + 2_000;
    while (getAgentDag("default", dagId)?.status !== "completed") {
      if (Date.now() > deadline) throw new Error("Gate DAG did not auto-resume.");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(getAgentDag("default", dagId)?.state_revision, 1);
    assert.deepEqual(Object.keys(getAgentDag("default", dagId)?.state || {}).sort(), ["_control", "approval", "gates", "nodes"]);
    const aggregationDeadline = Date.now() + 2_000;
    while (!listSessionMessages(session.session_id).some((message) => message.content.orchestration_summary === true)) {
      if (Date.now() > aggregationDeadline) throw new Error("Completed Gate DAG did not produce its Main Agent summary.");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const summaries = listSessionMessages(session.session_id).filter((message) => message.content.orchestration_summary === true);
    assert.equal(summaries.length, 1);
    assert.equal((summaries[0]?.content.runtime_facts as { dag?: { status?: string } })?.dag?.status, "completed");
    const completedActivity = listSessionMessages(session.session_id).find((message) =>
      message.kind === "agent_activity" && message.content.agent_dag_id === dagId && message.content.event === "completed"
    );
    assert.ok(completedActivity, "resolved Human Gate must publish a completed lifecycle activity.");
    assert.equal(completedActivity?.content.lifecycle_key, waitingActivity?.content.lifecycle_key);

    const firstTerminalDetail = await fetch(`${server.baseUrl}/api/sessions/${session.session_id}`);
    assert.equal(firstTerminalDetail.status, 200);
    assert.equal(firstTerminalDetail.headers.get("x-my-mate-session-projection-cache"), "stored");
    await firstTerminalDetail.arrayBuffer();
    const cachedTerminalDetail = await fetch(`${server.baseUrl}/api/sessions/${session.session_id}`);
    assert.equal(cachedTerminalDetail.status, 200);
    assert.equal(cachedTerminalDetail.headers.get("x-my-mate-session-projection-cache"), "hit");
    await cachedTerminalDetail.arrayBuffer();
  } finally {
    await server.close();
  }
});

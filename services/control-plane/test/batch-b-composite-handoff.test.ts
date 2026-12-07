import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { agentDagDeliveryAssessment } from "../src/agent-dag-aggregation.js";
import { expandedFanoutQuorum, isQuorumAbsorbedFailure, requiredJoinQuorum } from "../src/agent-dag-quorum-policy.js";
import { addAgentDagTask, createAgentDag, saveAgentDag } from "../src/agent-orchestration-store.js";
import { latestMainAgentRun } from "../src/agent-dag-fanout.js";
import { createAgentBindingSnapshot, createAgentRun, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import {
  applyConversationWorkspaceOperations,
  finalizeConversationCodingTransaction,
} from "../src/conversation-coding-workspace.js";
import { evaluateExplicitDagIntentConformance, normalizeDagDefinition } from "../src/orchestration-protocol.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSession, getSession, saveSession } from "../src/session-store.js";
import type { AgentDagRecord, AgentResultRecord } from "../src/types.js";
import { registerWorkspaceBinding } from "../src/workspace-binding-store.js";
import { postJson, resetTestRoot, startTestServer } from "./helpers.js";

function fixtureBinding(role: "worker" | "orchestrator" = "worker") {
  const connection = upsertProviderConnection({
    connection_id: "batch-b-conn",
    name: "Batch B",
    agent_runtime: "codex",
    provider: "openai",
    protocol: "openai-compatible",
    base_url: "https://batch-b.invalid",
    models: ["batch-b-model"],
    default_model: "batch-b-model",
    credential_source: "managed",
    api_key: "batch-b-secret-1234567890",
    status: "active",
    metadata: {},
  });
  recordProviderConnectionVerification(connection.connection_id, {
    status: "verified", tested_at: new Date().toISOString(), detail: "fixture", duration_ms: 1, model: "batch-b-model",
  });
  upsertAgentDefinition({
    agentId: `batch-b-${role}`,
    name: `Batch B ${role}`,
    createdBy: "test",
    version: {
      role,
      model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "batch-b-model", allow_runtime_override: false },
      tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 4 },
      workspace_policy: { read: true, write: false, allowed_project_ids: [] },
    },
  });
  return createAgentBindingSnapshot({ agentId: `batch-b-${role}` });
}

test("quorum: dynamic fan-out keeps tolerance instead of collapsing quorum into all", () => {
  // A join that depended only on the fan-out root (effectively "all") gets the
  // recommended fault-tolerant quorum for wide fan-out: 4 branches -> 3.
  assert.equal(expandedFanoutQuorum({ previousDependencyCount: 1, previousQuorum: 1, expandedDependencyCount: 4, materializedBranchCount: 4 }), 3);
  // A fixed non-fan-out dependency stays required next to the branch quorum.
  assert.equal(expandedFanoutQuorum({ previousDependencyCount: 2, previousQuorum: 2, expandedDependencyCount: 5, materializedBranchCount: 4 }), 4);
  // A quorum that already tolerated one failure keeps tolerating exactly one.
  assert.equal(expandedFanoutQuorum({ previousDependencyCount: 3, previousQuorum: 2, expandedDependencyCount: 6, materializedBranchCount: 4 }), 5);
  // Narrow fan-out stays strict.
  assert.equal(expandedFanoutQuorum({ previousDependencyCount: 1, previousQuorum: 1, expandedDependencyCount: 2, materializedBranchCount: 2 }), 2);
  assert.equal(requiredJoinQuorum({ join_policy: "any", join_quorum: null, depends_on: ["a", "b"] }), 1);
  assert.equal(requiredJoinQuorum({ join_policy: "quorum", join_quorum: 9, depends_on: ["a", "b"] }), 2);
});

test("quorum: an absorbed failed branch no longer blocks delivery assessment", () => {
  const node = (id: string, status: string, extra: Record<string, unknown> = {}) => ({
    node_id: id, task_id: `task_${id}`, name: id, kind: "agent_task", role: "worker", status,
    depends_on: [], join_policy: "all", join_quorum: null, metadata: {}, ...extra,
  });
  const dag = {
    dag_id: "dag_quorum", status: "completed", policy: { require_reviewer: false },
    nodes: [
      node("a", "completed"), node("b", "completed"), node("c", "completed"), node("d", "failed"),
      node("join", "completed", { depends_on: ["a", "b", "c", "d"], join_policy: "quorum", join_quorum: 3 }),
    ],
  } as unknown as AgentDagRecord;
  const verified = (taskId: string) => ({ task_id: taskId, status: "completed", verification: { status: "verified", evidence: {} } }) as unknown as AgentResultRecord;
  const results = new Map(["a", "b", "c", "join"].map((id) => [`task_${id}`, verified(`task_${id}`)]));
  assert.equal(isQuorumAbsorbedFailure(dag, dag.nodes[3]!), true);
  const assessment = agentDagDeliveryAssessment(dag, results) as { full?: boolean; gaps?: Array<{ node_id: string }> };
  assert.equal(assessment.gaps?.some((gap) => gap.node_id === "d"), false, JSON.stringify(assessment.gaps));
  // A failed branch feeding an "all" join remains a hard gap.
  const strict = structuredClone(dag) as AgentDagRecord;
  strict.nodes[4]!.join_policy = "all";
  assert.equal(isQuorumAbsorbedFailure(strict, strict.nodes[3]!), false);
});

test("single→multi handoff: files settled by an earlier turn are not re-required by a follow-up Workflow", () => {
  const definition = normalizeDagDefinition({
    schema_version: 1,
    title: "Follow-up", objective: "Implement the API and tests.", risk_level: "low",
    nodes: [
      { node_id: "backend", name: "Backend", kind: "agent_task", objective: "Write src/api.js", depends_on: [],
        agent_selector: { agent_id: "batch-b-worker", role: "worker" },
        output_contract: { expected_artifacts: ["src/api.js"] } },
      { node_id: "tests", name: "Tests", kind: "agent_task", objective: "Write tests/api.test.js", depends_on: [],
        agent_selector: { agent_id: "batch-b-worker", role: "worker" },
        output_contract: { expected_artifacts: ["tests/api.test.js"] } },
    ],
  } as never);
  const objective = "Inspect README.md and write docs/spec.md.\nNow implement src/api.js and tests/api.test.js in parallel.";
  const stale = evaluateExplicitDagIntentConformance({ objective, definition });
  assert.ok(stale.gaps.some((gap) => gap.includes("docs/spec.md")), "the accumulated goal alone still demands the settled file");
  const scoped = evaluateExplicitDagIntentConformance({ objective, definition, settledPaths: ["README.md", "docs/spec.md"] });
  assert.equal(scoped.gaps.some((gap) => gap.includes("docs/spec.md") || gap.includes("README.md")), false, JSON.stringify(scoped.gaps));
});

test("root supervising run of a non-orchestrator binding is found and can be closed", () => {
  resetTestRoot();
  const binding = fixtureBinding("worker");
  const session = createSession({ title: "Root run", provider_connection_id: binding.provider_connection_id, model: binding.model });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "root-run", title: "Root run",
    objective: "Root run identity", orchestratorBinding: binding, createdBy: "test" });
  addAgentDagTask({ dag, name: "only", objective: "only", binding, allowedTools: [], idempotencyKey: "only" });
  saveAgentDag(dag);
  const root = createAgentRun({ workspaceId: "default", kind: "conversation", bindingSnapshot: binding, sessionId: session.session_id,
    workflowRunId: dag.dag_id, nodeRunId: null, parentAgentRunId: null, executionOrigin: "initial",
    metadata: { agent_dag_id: dag.dag_id, root_orchestrator: true, provider_invocation: false } });
  assert.equal(latestMainAgentRun(dag)?.agent_run_id, root.agent_run_id);
});

test("rejecting a conversation coding Change Set releases the Task from waiting_human", async () => {
  resetTestRoot();
  const binding = fixtureBinding("worker");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-batch-b-reject-"));
  fs.writeFileSync(path.join(root, "hello.txt"), "v1\n", "utf8");
  const server = await startTestServer();
  try {
    const session = createSession({ title: "Reject coding changes", provider_connection_id: binding.provider_connection_id, model: binding.model });
    saveSession(session);
    registerWorkspaceBinding({ workspaceId: "default", sessionId: session.session_id, desktopInstanceId: "batch-b", capabilityId: "batch-b-cap",
      rootPath: root, displayName: "Reject", access: "sandbox-write", scope: "session" });
    applyConversationWorkspaceOperations({ session, idempotencyKey: "batch-b-op", operations: [{ kind: "write", path: "hello.txt", content: "v2\n" }] });
    const changeSet = finalizeConversationCodingTransaction(session);
    assert.ok(changeSet);
    const waiting = getSession(session.session_id)!;
    waiting.status = "waiting_human";
    waiting.metadata = { ...waiting.metadata, latest_workspace_change_set_id: changeSet.change_set_id, latest_orchestrator_intent: "workspace_change_review",
      pending_decision: "Review and apply or reject the Workspace Change Set." };
    saveSession(waiting);

    const rejected = await postJson(`${server.baseUrl}/api/runtime/workspace-change-sets/${encodeURIComponent(changeSet.change_set_id)}/reject`, { comment: "Not needed" });
    assert.equal(rejected.status, 200, JSON.stringify(rejected.body));
    const settled = getSession(session.session_id)!;
    assert.equal(settled.status, "completed");
    assert.equal(settled.metadata.latest_orchestrator_intent, "workspace_changes_rejected");
    assert.equal(settled.metadata.pending_decision, null);
    assert.equal(fs.readFileSync(path.join(root, "hello.txt"), "utf8"), "v1\n");
  } finally {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
  }
});

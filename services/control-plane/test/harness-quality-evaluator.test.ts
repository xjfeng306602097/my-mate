import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { dependencyResultDigest } from "../src/dependency-result-content.js";
import { evaluateLongTaskQuality, evaluateMemoryRetrievalQuality } from "../src/evaluation/harness-quality-evaluator.js";
import { addAgentDagTask, createAgentDag, getAgentTask, listAgentResults, saveAgentDag, saveAgentResult, saveAgentTask } from "../src/agent-orchestration-store.js";
import { createAgentBindingSnapshot, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { createMemory, updateMemory } from "../src/memory-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { runWithSystemWorkspaceContext } from "../src/request-security.js";
import { createSession } from "../src/session-store.js";
import { publishTaskArtifact } from "../src/durable-artifact-publisher.js";
import { registerLocalProject } from "../src/local-project-store.js";
import { bindTaskWorkspace } from "../src/task-workspace-store.js";
import { resetTestRoot } from "./helpers.js";
import type { AgentArtifactReference } from "../src/types.js";

function setupDag(options: { leaveFinalQueued?: boolean } = {}) {
  resetTestRoot();
  const connection = upsertProviderConnection({ connection_id: "quality-evaluator-provider", name: "Quality evaluator", agent_runtime: "glm", provider: "fixture", protocol: "openai-compatible", base_url: "https://fixture.invalid", models: ["fixture"], default_model: "fixture", api_key: "fixture-key", credential_source: "managed", status: "active", metadata: {} });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "deterministic local evaluator", duration_ms: 1, model: "fixture" });
  const definitions = [
    ["quality-main", "orchestrator", true, ["workspace_read_text", "workspace_apply_operations"]],
    ["quality-specialist", "specialist", false, ["workspace_read_text"]],
    ["quality-writer", "worker", true, ["workspace_read_text", "workspace_apply_operations"]],
    ["quality-reviewer", "reviewer", false, ["workspace_read_text"]],
  ] as const;
  for (const [agentId, role, write, tools] of definitions) upsertAgentDefinition({ agentId, name: agentId, createdBy: "quality-evaluator-test", version: {
    role, model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "fixture", allow_runtime_override: false },
    tool_policy: { allowed_tools: [...tools], denied_tools: [], max_tool_rounds: 4 }, workspace_policy: { read: true, write, allowed_project_ids: [] },
  } });
  const main = createAgentBindingSnapshot({ agentId: "quality-main" });
  const specialist = createAgentBindingSnapshot({ agentId: "quality-specialist" });
  const writer = createAgentBindingSnapshot({ agentId: "quality-writer" });
  const reviewer = createAgentBindingSnapshot({ agentId: "quality-reviewer" });
  const session = createSession({ title: "Quality DAG", provider_connection_id: connection.connection_id, model: "fixture", agent_id: main.agent_id });
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-quality-evaluator-"));
  const project = registerLocalProject({ workspaceId: "default", desktopInstanceId: "quality-evaluator", capabilityId: "quality-evaluator", rootPath: projectRoot, defaultOutputRelativePath: "outputs" });
  bindTaskWorkspace({ workspaceId: "default", sessionId: session.session_id, projectId: project.project_id, bindingId: "quality-evaluator", outputRelativePath: "outputs" });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "quality-dag", title: "Quality DAG", objective: "Preserve C-17 and deliver a report.", orchestratorBinding: main, createdBy: "quality-evaluator-test" });
  const research = addAgentDagTask({ dag, name: "Research", objective: "Return canonical citation C-17.", binding: specialist, idempotencyKey: "quality-research" });
  const write = addAgentDagTask({ dag, name: "Writer", objective: "Write outputs/report.md.", binding: writer, expectedOutput: { expected_artifacts: ["outputs/report.md"] }, idempotencyKey: "quality-writer" });
  const join = addAgentDagTask({ dag, name: "All join", objective: "Combine canonical upstream facts.", binding: main, dependsOn: [research.node.node_id, write.node.node_id], joinPolicy: "all", requiresUpstreamEvidence: true, idempotencyKey: "quality-join" });
  const review = addAgentDagTask({ dag, name: "Review", objective: "Review upstream evidence.", binding: reviewer, role: "reviewer", dependsOn: [join.node.node_id], idempotencyKey: "quality-review" });
  const pendingFinal = options.leaveFinalQueued
    ? addAgentDagTask({ dag, name: "Pending final", objective: "Publish final result.", binding: writer, idempotencyKey: "quality-pending-final" })
    : null;
  dag.status = "running";
  saveAgentDag(dag);
  const completed = (added: typeof research, summary: string, artifacts: AgentArtifactReference[] = []) => {
    const node = dag.nodes.find((candidate) => candidate.node_id === added.node.node_id)!;
    const result = saveAgentResult({ task_id: added.task.task_id, agent_run_id: `run-${added.node.node_id}`, producer_node_id: added.node.node_id, producer_task_id: added.task.task_id, status: "completed", summary, output: { summary }, artifact_refs: artifacts, evidence_refs: ["evidence:quality"], verification: { status: "verified", reviewer_agent_run_id: null, evidence: {} }, error_code: null, state_revision: 7 });
    node.status = "running";
    added.task.status = "running";
    saveAgentTask(added.task);
    saveAgentDag(dag);
    node.status = "completed";
    added.task.status = "completed";
    saveAgentTask(added.task);
    saveAgentDag(dag);
    return result;
  };
  const researchResult = completed(research, "constraint citation C-17 must survive compression");
  const reportContent = Buffer.from("# Report\n\nC-17 is preserved.\n", "utf8");
  const published = publishTaskArtifact({ sessionId: session.session_id, fileName: "report.md", content: reportContent })!;
  const writerResult = completed(write, "report delivered", [{ artifact_id: "artifact-report", kind: "workspace_file", name: "outputs/report.md", uri: null, mime_type: "text/markdown", sha256: createHash("sha256").update(reportContent).digest("hex"), size_bytes: reportContent.byteLength, producer_agent_run_id: "writer", metadata: { workspace_relative_path: published.published_relative_path, published_relative_path: published.published_relative_path } }]);
  completed(join, "joined C-17");
  completed(review, "review accepted");
  join.node.metadata.dependency_result_bindings = {
    [research.node.node_id]: { result_id: researchResult.result_id, state_revision: researchResult.state_revision, producer_node_id: researchResult.producer_node_id, producer_task_id: researchResult.producer_task_id, result_digest: dependencyResultDigest(researchResult), agent_run_id: researchResult.agent_run_id, generated_at: researchResult.generated_at || researchResult.created_at },
    [write.node.node_id]: { result_id: writerResult.result_id, state_revision: writerResult.state_revision, producer_node_id: writerResult.producer_node_id, producer_task_id: writerResult.producer_task_id, result_digest: dependencyResultDigest(writerResult), agent_run_id: writerResult.agent_run_id, generated_at: writerResult.generated_at || writerResult.created_at },
  };
  dag.status = "completed";
  dag.state_revision = 7;
  saveAgentDag(dag);
  return { dag, research, write, join, pendingFinal, completed, projectRoot };
}

test("long-task quality evaluator reads canonical upstream evidence, roles, join, capabilities, and delivery", () => {
  const { dag, write, join } = setupDag();
  const input = { workspace_id: "default", dag_id: dag.dag_id, required_roles: ["orchestrator", "specialist", "worker", "reviewer"] as const, all_join_node_id: join.node.node_id, expected_parallel_branches: [dag.nodes[0]!.node_id, write.node.node_id], required_references: ["C-17"], required_final_text: ["C-17"], forbidden_final_text: ["C-18"], required_writer_tools: { [write.node.node_id]: ["workspace_apply_operations"] }, required_deliverables: { [write.node.node_id]: [{ path: "outputs/report.md", required_text: ["C-17"], forbidden_text: ["C-18"] }] } };
  const passing = evaluateLongTaskQuality(input);
  assert.equal(passing.passed, true, JSON.stringify(passing));

  saveAgentResult({ task_id: write.task.task_id, agent_run_id: "run-missing-delivery", producer_node_id: write.node.node_id, producer_task_id: write.task.task_id, status: "completed", summary: "claimed delivery without artifact", output: {}, artifact_refs: [], evidence_refs: [], verification: { status: "verified", reviewer_agent_run_id: null, evidence: {} }, error_code: null, state_revision: 8 });
  const missingDelivery = evaluateLongTaskQuality(input);
  assert.equal(missingDelivery.passed, false);
  assert.equal(missingDelivery.findings.some((finding) => finding.id.includes("deliverable") && !finding.passed), true);
});

test("long-task quality evaluator rejects a final summary that omits or corrupts canonical references and deliverable bytes", () => {
  for (const mutation of ["omitted_reference", "wrong_reference", "hash", "text"] as const) {
    const { dag, write, join, completed, projectRoot } = setupDag();
    const input = { workspace_id: "default", dag_id: dag.dag_id, required_roles: ["orchestrator", "specialist", "worker", "reviewer"] as const, all_join_node_id: join.node.node_id, expected_parallel_branches: [dag.nodes[0]!.node_id, write.node.node_id], required_references: ["C-17"], required_deliverables: { [write.node.node_id]: [{ path: "outputs/report.md", required_text: ["C-17"] }] } };
    if (mutation === "omitted_reference" || mutation === "wrong_reference") {
      saveAgentResult({ task_id: join.task.task_id, agent_run_id: "run-join-mutated", producer_node_id: join.node.node_id, producer_task_id: join.task.task_id, status: "completed", summary: mutation === "omitted_reference" ? "joined without the citation" : "joined C-18", output: {}, artifact_refs: [], evidence_refs: [], verification: { status: "verified", reviewer_agent_run_id: null, evidence: {} }, error_code: null, state_revision: 8 });
    }
    if (mutation === "hash") {
      fs.writeFileSync(path.join(projectRoot, "outputs", "report.md"), "tampered", "utf8");
    }
    if (mutation === "text") {
      const file = path.join(projectRoot, "outputs", "report.md");
      fs.writeFileSync(file, "# Report\n\nC-18 is preserved.\n", "utf8");
      const content = fs.readFileSync(file);
      saveAgentResult({ task_id: write.task.task_id, agent_run_id: "run-writer-text", producer_node_id: write.node.node_id, producer_task_id: write.task.task_id, status: "completed", summary: "report delivered", output: {}, artifact_refs: [{ artifact_id: "artifact-report-text", kind: "workspace_file", name: "outputs/report.md", uri: null, mime_type: "text/markdown", sha256: createHash("sha256").update(content).digest("hex"), size_bytes: content.byteLength, producer_agent_run_id: "writer", metadata: { workspace_relative_path: "outputs/report.md", published_relative_path: "outputs/report.md" } }], evidence_refs: [], verification: { status: "verified", reviewer_agent_run_id: null, evidence: {} }, error_code: null, state_revision: 8 });
    }
    assert.equal(evaluateLongTaskQuality(input).passed, false, mutation);
  }
});

test("long-task quality evaluator fails closed for terminal result ownership and deliverable metadata", () => {
  const cases = ["failed_final", "failed_delivery", "missing_hash", "missing_file", "escaped_path", "binary_text", "missing_node"] as const;
  for (const mutation of cases) {
    const { dag, write, join, projectRoot } = setupDag();
    const input = {
      workspace_id: "default", dag_id: dag.dag_id, required_roles: ["orchestrator", "specialist", "worker", "reviewer"] as const,
      all_join_node_id: join.node.node_id, expected_parallel_branches: [dag.nodes[0]!.node_id, write.node.node_id],
      required_references: ["C-17"], required_deliverables: {
        [write.node.node_id]: [{ path: "outputs/report.md", required_text: mutation === "binary_text" ? ["C-17"] : [] }],
        ...(mutation === "missing_node" ? { "node-does-not-exist": ["outputs/missing.md"] } : {}),
      },
    };
    const reportPath = path.join(projectRoot, "outputs", "report.md");
    const sourceArtifact = listAgentResults(write.task.task_id).at(-1)!.artifact_refs[0]!;
    if (mutation === "failed_final") {
      saveAgentResult({ task_id: join.task.task_id, agent_run_id: "run-join-failed", producer_node_id: join.node.node_id, producer_task_id: join.task.task_id, status: "failed", summary: "C-17", output: {}, artifact_refs: [], evidence_refs: [], verification: { status: "rejected", reviewer_agent_run_id: null, evidence: {} }, error_code: "failed", state_revision: 8 });
    }
    if (mutation === "failed_delivery" || mutation === "missing_hash" || mutation === "escaped_path" || mutation === "binary_text") {
      if (mutation === "binary_text") fs.writeFileSync(reportPath, Buffer.from([0, 67, 45, 49, 55]));
      const content = fs.readFileSync(reportPath);
      const metadata = { ...sourceArtifact.metadata };
      if (mutation === "escaped_path") {
        const outside = fs.mkdtempSync(path.join(os.tmpdir(), "my-mate-quality-escape-"));
        fs.writeFileSync(path.join(outside, "report.md"), content);
        try { fs.symlinkSync(outside, path.join(projectRoot, "escape"), process.platform === "win32" ? "junction" : "dir"); }
        catch { metadata.published_relative_path = "../outside/report.md"; }
        if (fs.existsSync(path.join(projectRoot, "escape"))) metadata.published_relative_path = "escape/report.md";
      }
      saveAgentResult({ task_id: write.task.task_id, agent_run_id: `run-writer-${mutation}`, producer_node_id: write.node.node_id, producer_task_id: write.task.task_id, status: mutation === "failed_delivery" ? "failed" : "completed", summary: "report", output: {}, artifact_refs: [{ ...sourceArtifact, sha256: mutation === "missing_hash" ? null : createHash("sha256").update(content).digest("hex"), size_bytes: content.byteLength, metadata }], evidence_refs: [], verification: { status: mutation === "failed_delivery" ? "rejected" : "verified", reviewer_agent_run_id: null, evidence: {} }, error_code: mutation === "failed_delivery" ? "failed" : null, state_revision: 8 });
    }
    if (mutation === "missing_file") fs.rmSync(reportPath);
    assert.equal(evaluateLongTaskQuality(input).passed, false, mutation);
  }
});

test("quality requires verified final results and an exact published path rather than a matching artifact name", () => {
  for (const mutation of ["verification", "path_alias"] as const) {
    const { dag, join, write } = setupDag();
    const original = listAgentResults(mutation === "verification" ? join.task.task_id : write.task.task_id).at(-1)!;
    saveAgentResult({ ...original, generated_at: undefined, agent_run_id: `mutated-${mutation}`, verification: { ...original.verification, status: mutation === "verification" ? "unverified" : "verified" }, artifact_refs: mutation === "path_alias" ? original.artifact_refs.map(artifact => ({ ...artifact, metadata: { ...artifact.metadata, published_relative_path: "outputs/other.md", workspace_relative_path: "outputs/other.md" } })) : original.artifact_refs });
    const result = evaluateLongTaskQuality({ workspace_id: "default", dag_id: dag.dag_id, required_roles: [], all_join_node_id: join.node.node_id, expected_parallel_branches: [dag.nodes[0]!.node_id, write.node.node_id] });
    assert.equal(result.passed, false, mutation);
  }
});

test("fact assertions reject copied references with changed values and report unevaluated semantics explicitly", () => {
  const { dag, join, research, write } = setupDag();
  const source = listAgentResults(research.task.task_id).at(-1)!;
  const final = listAgentResults(join.task.task_id).at(-1)!;
  const updated = saveAgentResult({ ...source, generated_at: undefined, agent_run_id: "fact-source", output: { price: 10 }, typed_output: { price: 10 }, evidence_refs: ["C-17"] });
  (join.node.metadata.dependency_result_bindings as Record<string, Record<string, unknown>>)[research.node.node_id] = { result_id: updated.result_id, result_digest: dependencyResultDigest(updated), state_revision: updated.state_revision, producer_node_id: research.node.node_id, producer_task_id: research.task.task_id };
  saveAgentDag(dag);
  const input = { workspace_id: "default", dag_id: dag.dag_id, required_roles: [], all_join_node_id: join.node.node_id, expected_parallel_branches: [research.node.node_id, write.node.node_id], required_facts: [{ reference: "C-17", source_node_id: research.node.node_id, source_path: ["price"], final_path: ["price"], expected: 10 }] };
  for (const price of [20, 10]) {
    saveAgentResult({ ...final, generated_at: undefined, agent_run_id: `fact-final-${price}`, output: { price }, typed_output: { price }, evidence_refs: ["C-17"] });
    const result = evaluateLongTaskQuality(input);
    assert.equal(result.passed, price === 10, JSON.stringify(result));
    assert.equal(result.semantic_status, price === 10 ? "facts_verified" : "failed");
  }
  assert.equal(evaluateLongTaskQuality({ ...input, required_facts: [] }).semantic_status, "not_evaluated");
});

test("long-task quality evaluator rejects a queued final node even when a result exists", () => {
  const { dag, write, join, pendingFinal } = setupDag({ leaveFinalQueued: true });
  assert.ok(pendingFinal);
  saveAgentResult({ task_id: pendingFinal.task.task_id, agent_run_id: "run-pending-final", producer_node_id: pendingFinal.node.node_id, producer_task_id: pendingFinal.task.task_id, status: "completed", summary: "C-17", output: {}, artifact_refs: [], evidence_refs: [], verification: { status: "verified", reviewer_agent_run_id: null, evidence: {} }, error_code: null, state_revision: 8 });
  const evaluation = evaluateLongTaskQuality({ workspace_id: "default", dag_id: dag.dag_id, required_roles: ["orchestrator", "specialist", "worker", "reviewer"], all_join_node_id: join.node.node_id, final_result_node_id: pendingFinal.node.node_id, expected_parallel_branches: [dag.nodes[0]!.node_id, write.node.node_id], required_references: ["C-17"] });
  assert.equal(evaluation.findings.find((finding) => finding.id === "final_result")?.passed, false);
  assert.equal(evaluation.passed, false);
});

test("long-task quality evaluator rejects mutated role, serial branch, digest, and writer capability", () => {
  const cases = ["role", "serial", "digest", "capability"] as const;
  for (const mutation of cases) {
    const { dag, write, join } = setupDag();
    const input = { workspace_id: "default", dag_id: dag.dag_id, required_roles: ["orchestrator", "specialist", "worker", "reviewer"] as const, all_join_node_id: join.node.node_id, expected_parallel_branches: [dag.nodes[0]!.node_id, write.node.node_id], required_writer_tools: { [write.node.node_id]: ["workspace_apply_operations"] }, required_deliverables: { [write.node.node_id]: ["outputs/report.md"] } };
    if (mutation === "role") dag.nodes.find((node) => node.role === "reviewer")!.role = "worker";
    if (mutation === "serial") dag.nodes.find((node) => node.node_id === write.node.node_id)!.depends_on = [dag.nodes[0]!.node_id];
    if (mutation === "digest") (dag.nodes.find((node) => node.node_id === join.node.node_id)!.metadata.dependency_result_bindings as Record<string, Record<string, unknown>>)[dag.nodes[0]!.node_id]!.result_digest = "tampered";
    if (mutation === "capability") {
      const persisted = getAgentTask("default", write.task.task_id)!;
      persisted.permission_ceiling.allowed_tools = ["workspace_read_text"];
      saveAgentTask(persisted);
      assert.deepEqual(getAgentTask("default", write.task.task_id)?.permission_ceiling.allowed_tools, ["workspace_read_text"]);
    }
    if (mutation !== "capability") saveAgentDag(dag);
    assert.equal(evaluateLongTaskQuality(input).passed, false, mutation);
  }
});

test("Memory quality evaluator rejects an empty or negative-only release corpus", async () => {
  assert.equal((await evaluateMemoryRetrievalQuality({ cases: [] })).passed, false);
  const result = await evaluateMemoryRetrievalQuality({ cases: [{ name: "negative-only",
    search: { query: "absent-corpus-query", workspaceId: "default", principalId: "quality-owner" }, expected_memory_ids: [] }] });
  assert.equal(result.passed, false);
});

test("Memory quality evaluator executes retrieval against annotated isolated corpus and rejects cross-scope and stale records", async () => {
  resetTestRoot();
  const workspace = "quality-memory";
  const owner = "quality-owner";
  const corpus = runWithSystemWorkspaceContext(workspace, () => ({
    release: createMemory({ scope_kind: "workspace", kind: "fact", content: "zephyr-quartz release checklist", tags: ["release"] }),
    private: createMemory({ scope_kind: "user", scope_id: owner, kind: "fact", content: "lilac-ember preference" }),
    chinese: createMemory({ scope_kind: "user", scope_id: owner, kind: "fact", content: "星云-琥珀 发布核对清单" }),
    agent: createMemory({ scope_kind: "agent", scope_id: "quality-agent", kind: "fact", content: "saffron-cinder agent runbook" }),
    foreignUser: createMemory({ scope_kind: "user", scope_id: "other-owner", kind: "fact", content: "lilac-ember private distractor" }),
    expired: createMemory({ scope_kind: "user", scope_id: owner, kind: "fact", content: "obsolete-cedar record", expires_at: "2020-01-01T00:00:00.000Z" }),
    stale: createMemory({ scope_kind: "user", scope_id: owner, kind: "fact", content: "retired-onyx deployment rule" }),
  }));
  const current = runWithSystemWorkspaceContext(workspace, () => updateMemory(corpus.stale.memory_id, { content: "current-onyx deployment rule" }))!;
  const foreignWorkspace = runWithSystemWorkspaceContext("quality-memory-foreign", () => createMemory({ scope_kind: "workspace", kind: "fact", content: "zephyr-quartz release checklist" }));
  const evaluation = await evaluateMemoryRetrievalQuality({ cases: [
    { name: "workspace", search: { query: "zephyr-quartz release checklist", workspaceId: workspace, principalId: owner, scopeKind: "workspace", limit: 5 }, expected_memory_ids: [corpus.release.memory_id], forbidden_memory_ids: [foreignWorkspace.memory_id] },
    { name: "owner", search: { query: "lilac-ember preference", workspaceId: workspace, principalId: owner, scopeKind: "user", limit: 5 }, expected_memory_ids: [corpus.private.memory_id], forbidden_memory_ids: [corpus.foreignUser.memory_id] },
    { name: "cjk", search: { query: "星云-琥珀 发布核对清单", workspaceId: workspace, principalId: owner, scopeKind: "user", limit: 5 }, expected_memory_ids: [corpus.chinese.memory_id] },
    { name: "agent", search: { query: "saffron-cinder agent runbook", workspaceId: workspace, principalId: owner, agentId: "quality-agent", scopeKind: "agent", limit: 5 }, expected_memory_ids: [corpus.agent.memory_id] },
    { name: "expired", search: { query: "obsolete-cedar record", workspaceId: workspace, principalId: owner, scopeKind: "user", limit: 5 }, expected_memory_ids: [], forbidden_memory_ids: [corpus.expired.memory_id] },
    { name: "stale", search: { query: "current-onyx deployment rule", workspaceId: workspace, principalId: owner, scopeKind: "user", limit: 5 }, expected_memory_ids: [corpus.stale.memory_id], expected_memory_versions: { [corpus.stale.memory_id]: current.version } },
  ], thresholds: { precision: 1, recall: 1 } });
  assert.equal(evaluation.passed, true, JSON.stringify(evaluation));
  assert.equal(evaluation.precision, 1);
  assert.equal(evaluation.recall, 1);
});

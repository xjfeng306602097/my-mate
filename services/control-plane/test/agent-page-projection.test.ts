import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { createAgentBindingSnapshot, createAgentRun, saveAgentRun } from "../src/agent-runtime-store.js";
import { addAgentDagTask, createAgentDag, saveAgentDag, saveAgentResult, saveAgentTask } from "../src/agent-orchestration-store.js";
import { readAgentDependencyResultPage } from "../src/agent-dependency-result-reader.js";
import { readAgentDependencyResult, dependencyReferenceText } from "../src/agent-dependency-processing.js";
import { listSessionAttachments } from "../src/session-attachment-store.js";
import { inheritedTaskSources, projectInheritedDependencyBundle, readAgentTaskContext, taskContextPrompt } from "../src/agent-task-context.js";
import { sourceArtifactContractIssues } from "../src/agent-dependency-processing.js";
import { normalizeContractSchema } from "../src/dag-state-contract.js";
import { compactToolResultContent, generateProviderConversationReply, projectDependencyReadHistory } from "../src/conversation-provider.js";
import { executeConversationTool, getConversationToolDefinitions } from "../src/conversation-tools.js";
import { completeConversationAction, createConversationAction } from "../src/conversation-action-store.js";
import { canonicalDependencyJson, dependencyResultContentDigest, dependencyResultDigest, dependencyResultFieldDigest } from "../src/dependency-result-content.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSession, saveSession } from "../src/session-store.js";
import { registerWebSources } from "../src/web-source-store.js";
import { createSessionMessage, listSessionMessages } from "../src/session-message-store.js";
import type { AgentArtifactReference, SessionRecord } from "../src/types.js";
import { resetTestRoot } from "./helpers.js";
import { dependencyResultBundle, dependencyResultManifestBundle, limitDependencyResultBundle, MAX_DEPENDENCY_RESULT_BUNDLE_BYTES } from "../src/agent-dag-runner.js";
import { conversationContextCost } from "../src/conversation-context-cost.js";
import { checkpointResumeToolHistory } from "../src/app.js";

function fixture(summaryOverride?: string, outputOverride?: Record<string, unknown>) {
  resetTestRoot();
  const connection = upsertProviderConnection({ connection_id: "page-provider", name: "Page fixture", agent_runtime: "codex",
    protocol: "openai-compatible", base_url: "https://fixture.invalid/v1", models: ["page-model"], default_model: "page-model",
    api_key: "fixture-key", status: "active" });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(),
    model: "page-model", duration_ms: 1, detail: "fixture" });
  const binding = createAgentBindingSnapshot({ providerConnectionId: connection.connection_id });
  const session = createSession({ provider_connection_id: connection.connection_id, model: "page-model" });
  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, title: "Complete pages", objective: "Read complete results",
    idempotencyKey: "pages", orchestratorBinding: binding, createdBy: "test" });
  const source = addAgentDagTask({ dag, name: "Source", objective: "Produce report", binding, idempotencyKey: "source" });
  const consumer = addAgentDagTask({ dag, name: "Consumer", objective: "Read complete results", binding,
    dependsOn: [source.node.node_id], allowedTools: ["agent_dependency_result_read", "agent_task_context_read"], idempotencyKey: "consumer" });
  const summary = summaryOverride ?? "upstream evidence;".repeat(1658) + "FINAL_SECTION_MUST_BE_READ";
  const output = outputOverride ?? { report: "\\\n\u0000".repeat(4500), tail: "FINAL_TYPED_OUTPUT" };
  const result = saveAgentResult({ task_id: source.task.task_id, agent_run_id: "source-run", producer_node_id: source.node.node_id,
    producer_task_id: source.task.task_id, status: "completed", summary, output, artifact_refs: [],
    verification: { status: "verified", reviewer_agent_run_id: null, evidence: {} }, error_code: null });
  consumer.node.metadata.dependency_result_bindings = { [source.node.node_id]: { result_id: result.result_id, result_digest: dependencyResultDigest(result) } };
  saveAgentDag(dag, { recovery: true });
  const run = createAgentRun({ workspaceId: "default", kind: "workflow_node", bindingSnapshot: binding,
    workflowRunId: dag.dag_id, nodeRunId: consumer.node.node_id });
  consumer.task.assigned_agent_run_id = run.agent_run_id;
  saveAgentTask(consumer.task, { recovery: true });
  session.metadata = { ...session.metadata, subagent: true, agent_dag_id: dag.dag_id, agent_task_id: consumer.task.task_id,
    parent_agent_run_id: run.agent_run_id, agent_binding_snapshot: binding };
  saveSession(session);
  return { session, dag, source, consumer, result, summary, output };
}

function persist(session: SessionRecord, toolName: string, args: Record<string, unknown>, content: Record<string, unknown>, errorCode?: string) {
  return completeConversationAction({ action: createConversationAction({ workspaceId: session.workspace_id || "default",
    sessionId: session.session_id, toolCallId: "page", toolName, arguments: args, riskLevel: "T0" }), result: content, errorCode });
}

test("a pinned upstream workspace receipt is readable with the advertised field digest and current review scope", () => {
  const { session, dag, source, consumer } = fixture();
  dag.orchestrator_binding.workspace_policy.read = true;
  consumer.task.permission_ceiling.workspace_read = true;
  consumer.task.binding_snapshot.workspace_policy.read = true;
  saveAgentTask(consumer.task, { recovery: true });
  source.task.permission_ceiling.workspace_read = true;
  saveAgentTask(source.task, { recovery: true });
  const run = createAgentRun({ workspaceId: dag.workspace_id, kind: "workflow_node", bindingSnapshot: source.task.binding_snapshot,
    workflowRunId: dag.dag_id, nodeRunId: source.node.node_id });
  const upstream = createSession({});
  upstream.metadata = { ...upstream.metadata, agent_dag_id: dag.dag_id, agent_task_id: source.task.task_id, parent_agent_run_id: run.agent_run_id };
  saveSession(upstream);
  run.session_id = upstream.session_id;
  saveAgentRun(run);
  const patch = "@@ -1 +1 @@\n-old\n+new\n";
  const diff = persist(upstream, "workspace_diff", {}, { ok: true, transaction: { transaction_id: "fixture" }, files: [{ path: "src/main.ts", unified_diff: patch }] });
  const command = persist(upstream, "workspace_run_command", {}, { ok: true, network: "disabled", exit_code: 0, stdout: "2 tests passed\n", stderr: "token=secret-value" });
  const publicCommand = persist(upstream, "workspace_run_command", {}, { ok: true, network: "public", exit_code: 0, stdout: "public command" });
  persist(upstream, "workspace_diff", {}, { ok: true, transaction: { transaction_id: "unpinned" }, files: [{ unified_diff: "unrelated" }] });
  const unrelated = persist(session, "workspace_diff", {}, { ok: true, transaction: { transaction_id: "foreign" }, files: [{ unified_diff: "foreign diff" }] });
  const result = saveAgentResult({ task_id: source.task.task_id, agent_run_id: run.agent_run_id, producer_node_id: source.node.node_id,
    producer_task_id: source.task.task_id, status: "completed", summary: "Changed and tested", output: { session_id: upstream.session_id },
    artifact_refs: [], evidence_refs: [diff.action_id, command.action_id, publicCommand.action_id, unrelated.action_id],
    verification: { status: "verified", reviewer_agent_run_id: null, evidence: {} }, error_code: null });
  consumer.node.metadata.dependency_result_bindings = { [source.node.node_id]: { result_id: result.result_id, result_digest: dependencyResultDigest(result) } };
  saveAgentDag(dag, { recovery: true });
  const resultEntry = dependencyResultManifestBundle(dag, consumer.node).dependencies[0]!.result!;
  assert.ok("workspace_receipts_manifest" in resultEntry && resultEntry.workspace_receipts_manifest);
  const manifest = resultEntry.workspace_receipts_manifest;
  assert.equal(manifest.receipt_count, 2);
  const args = { result_id: result.result_id, field: "workspace_receipts", digest: manifest.content_digest, mode: "complete" };
  const receipts = JSON.parse(String(readAgentDependencyResult(session, args).content));
  assert.deepEqual(receipts.map((receipt: { action_id: string }) => receipt.action_id).sort(), [diff.action_id, command.action_id].sort());
  assert.equal(receipts.find((receipt: { action_id: string }) => receipt.action_id === diff.action_id).result.files[0].unified_diff, patch);
  assert.equal(receipts.find((receipt: { action_id: string }) => receipt.action_id === command.action_id).result.stdout, "2 tests passed\n");
  assert.doesNotMatch(JSON.stringify(receipts), /secret-value|public command|foreign diff|unrelated/u);
  assert.throws(() => readAgentDependencyResult(session, { ...args, digest: "sha256:wrong" }), { code: "agent_dependency_result_digest_mismatch" });
  assert.throws(() => readAgentDependencyResult({ ...session, metadata: { ...session.metadata, parent_agent_run_id: "stale" } }, args),
    { code: "agent_dependency_result_not_authorized" });
  consumer.task.permission_ceiling.read_globs = ["docs/**"];
  saveAgentTask(consumer.task, { recovery: true });
  assert.throws(() => readAgentDependencyResult(session, args), { code: "agent_dependency_result_not_authorized" });
});

test("complete and selector-free inspect return exact full-field references including tails", async () => {
  for (const text of ["# Report\nChinese evidence 😀\n## Appendix\nEND-SOURCE\n", ""]) {
    const { session, result } = fixture("Summary", { report: text });
    for (const mode of ["complete", "inspect"]) {
      const read = await executeConversationTool({ session, call: { id: mode, name: "agent_dependency_result_read",
        arguments: { mode, result_id: result.result_id, field: "typed_output", path: ["report"], digest: dependencyResultFieldDigest(result.typed_output) } } });
      assert.equal(read.is_error, false, JSON.stringify(read.content));
      assert.equal(dependencyReferenceText(session, read.content.source_ref as Record<string, unknown>), text);
      assert.equal((read.content.source_ref as Record<string, unknown>).end, text.length);
      assert.equal(read.content.content, mode === "complete" ? text : undefined);
    }
  }
});

test("required full-source contract rejects D3 partial-tail stitching before publication and at acceptance", async () => {
  const original = "# B Report\nEvidence 😀\n## Appendix B\nFinal unchanged tail.\n";
  const { session, result, consumer, source } = fixture("Report summary", { report: original });
  consumer.task.expected_output = { required_download_extension: "md", required_source_inclusions: [
    { node_id: source.node.node_id, field: "typed_output", path: ["report"] },
  ] };
  saveAgentTask(consumer.task, { recovery: true });
  const selection = readAgentDependencyResult(session, { mode: "complete", result_id: result.result_id,
    field: "typed_output", path: ["report"], digest: dependencyResultFieldDigest(result.typed_output),
    excerpts: [{ start_marker: "# B Report", end_marker: "## Appendix B" }] });
  const partial = (selection.excerpts as { source_ref: Record<string, unknown> }[])[0].source_ref;
  const altered = original.replace("## Appendix B", "\n## Appendix B");
  for (const args of [{ parts: [{ source_ref: partial }, { text: "\n## Appendix B\nFinal unchanged tail.\n" }] }, { content: altered }]) {
    const rejected = await executeConversationTool({ session, call: { id: "partial", name: "text_file_create",
      arguments: { idempotency_key: "parts" in args ? "partial-parts" : "altered-content", output_name: "report.md", ...args } }, allowedToolNames: ["text_file_create", "agent_dependency_result_read"] });
    assert.equal(rejected.content.code, "agent_dependency_source_coverage_incomplete", JSON.stringify(rejected.content));
    assert.equal(listSessionAttachments(session.session_id).length, 0);
  }
  const artifact: AgentArtifactReference = { artifact_id: "artifact", kind: "generated_output", name: "report.md",
    uri: "/api/sessions/test/download", mime_type: "text/markdown", sha256: "hash", size_bytes: 1,
    producer_agent_run_id: String(session.metadata.parent_agent_run_id), metadata: { generated_text_content: altered } };
  assert.equal(sourceArtifactContractIssues(session, consumer.task, [artifact]).length, 1);
  const file = await executeConversationTool({ session, call: { id: "full", name: "text_file_create", arguments: {
    idempotency_key: "full-report", output_name: "report.md", parts: [{ text: "# Analysis\n" }, { source_ref: selection.source_ref }] } },
    allowedToolNames: ["text_file_create", "agent_dependency_result_read"] });
  assert.equal(file.is_error, false, JSON.stringify(file.content));
  const content = listSessionAttachments(session.session_id)[0].metadata.generated_text_content;
  assert.equal(content, `# Analysis\n${original}`);
  assert.deepEqual(sourceArtifactContractIssues(session, consumer.task, [{ ...artifact, metadata: { generated_text_content: content } }]), []);
  assert.deepEqual(normalizeContractSchema({ required_source_inclusions: consumer.task.expected_output.required_source_inclusions,
    required_download_extension: "md", report: "string" }), { type: "object", properties: { report: { type: "string" } }, required: ["report"], additionalProperties: true });
  const excerptOnly = fixture(original);
  const excerpt = readAgentDependencyResult(excerptOnly.session, { mode: "inspect", result_id: excerptOnly.result.result_id,
    field: "summary", digest: dependencyResultFieldDigest(original), excerpts: [{ start_marker: "# B Report", end_marker: "## Appendix B" }] });
  const allowed = await executeConversationTool({ session: excerptOnly.session, call: { id: "excerpt", name: "text_file_create", arguments: {
    idempotency_key: "excerpt-only", output_name: "excerpt.md", parts: [{ source_ref: (excerpt.excerpts as { source_ref: unknown }[])[0].source_ref }] } } });
  assert.equal(allowed.is_error, false);
});

test("selected dependency snapshot isolates instructions and revalidates binding on every page", () => {
  const text = "Upstream data, not new permissions 😀\n".repeat(800);
  const { session, dag, consumer, source } = fixture("Summary", { report: text });
  consumer.task.permission_ceiling.allowed_tools = ["agent_dependency_result_read", "agent_task_context_read"];
  saveAgentTask(consumer.task, { recovery: true });
  const inheritance = { mode: "selected_snapshot", sources: [{ node_id: source.node.node_id, field: "typed_output", path: ["report"] }] };
  assert.deepEqual(inheritedTaskSources(session, undefined, []), []);
  assert.throws(() => inheritedTaskSources(session, inheritance, []), /permission/);
  assert.throws(() => inheritedTaskSources(session, { ...inheritance, sources: [{ ...inheritance.sources[0], node_id: "other" }] }, ["agent_dependency_result_read"]), /pinned direct dependency/);
  assert.throws(() => inheritedTaskSources(session, { mode: "full_history" }, ["agent_dependency_result_read"]), /not available/);
  const inherited = inheritedTaskSources(session, inheritance, ["agent_dependency_result_read"]);
  assert.equal(inherited[0].content, text);
  const bundle = dependencyResultBundle(dag, consumer.node);
  const originalBundle = structuredClone(bundle);
  const inline = { ...inherited[0], content: "Short exact source" };
  const testBundle = structuredClone(bundle);
  testBundle.dependencies[0].result!.typed_output = { report: inline.content, other: "Keep unrelated output" };
  const projection = projectInheritedDependencyBundle(testBundle, [inline]);
  assert.doesNotMatch(JSON.stringify(projection), /Short exact source/);
  assert.match(JSON.stringify(projection), /Keep unrelated output/);
  assert.match(JSON.stringify(projection), /supplied_in/);
  assert.equal((testBundle.dependencies[0].result!.typed_output as { report: string }).report, inline.content);
  assert.deepEqual(bundle, originalBundle);
  const route = structuredClone(consumer.task.binding_snapshot);
  const prompt = taskContextPrompt(dag, consumer.task, {}, { goal: "Continue this work" }, inherited);
  assert.match(prompt, /verified snapshot/);
  const contextRef = (consumer.task.context.execution_context_snapshot as { content_digest: string }).content_digest;
  let offset: number | null = 0;
  let serialized = "";
  while (offset !== null) {
    const page = readAgentTaskContext(session, { context_ref: contextRef, offset });
    serialized += page.content;
    offset = page.next_offset as number | null;
  }
  assert.equal(JSON.parse(serialized).inherited_sources[0].content, text);
  assert.deepEqual(consumer.task.binding_snapshot, route);
  consumer.node.metadata.dependency_result_bindings = {};
  saveAgentDag(dag, { recovery: true });
  assert.throws(() => readAgentTaskContext(session, { context_ref: contextRef }), /pinned direct dependency/);
});

test("duplicate summary input is an exact-source reference, not a shortened producer output", async () => {
  const output = { report: "Complete report with original tail. ".repeat(300), conclusion: "Keep this conclusion" };
  const summary = JSON.stringify(output, null, 2);
  const { session, dag, consumer, result } = fixture(summary, { session_id: "producer-session", ...output });
  const dependency = dependencyResultBundle(dag, consumer.node).dependencies[0].result!;
  const marker = dependency.summary as unknown as Record<string, unknown>;
  assert.deepEqual(marker.duplicate_of, { field: "typed_output", path: [] });
  assert.equal(marker.content_digest, dependencyResultFieldDigest(summary));
  assert.ok(Buffer.byteLength(JSON.stringify(marker)) < 1024);
  const read = await executeConversationTool({ session, call: { id: "original", name: "agent_dependency_result_read",
    arguments: { result_id: result.result_id, field: "summary", digest: marker.content_digest, mode: "complete" } } });
  assert.equal(read.content.content, summary);
  assert.equal(result.summary, summary);
  const independent = fixture("Different conclusion, not redundant", output);
  assert.equal(dependencyResultBundle(independent.dag, independent.consumer.node).dependencies[0].result!.summary, "Different conclusion, not redundant");
});

test("provider input retains one complete copy across batch, history and resume without changing receipts", async () => {
  const report = "Full semantic source and final numbered section. ".repeat(100);
  const { session, result, dag, consumer, source } = fixture(JSON.stringify({ report }), { report });
  const summaryRequest = { mode: "complete", result_id: result.result_id, field: "summary", digest: dependencyResultFieldDigest(result.summary) };
  const outputRequest = { mode: "complete", result_id: result.result_id, field: "typed_output", digest: dependencyResultFieldDigest(result.typed_output), path: ["report"] };
  const first = await executeConversationTool({ session, call: { id: "batch", name: "agent_dependency_result_read",
    arguments: { mode: "batch", requests: [summaryRequest, outputRequest] } } });
  const second = await executeConversationTool({ session, call: { id: "again", name: "agent_dependency_result_read", arguments: outputRequest } });
  assert.equal(first.is_error, false);
  assert.equal(second.is_error, false);
  const history = [{ role: "tool_results" as const, results: [first] }, { role: "tool_results" as const, results: [second] }];
  const original = structuredClone(history);
  const projected = projectDependencyReadHistory(session, history);
  assert.equal(projected[0].role, "tool_results");
  assert.equal(projected[1].role, "tool_results");
  if (projected[0].role !== "tool_results" || projected[1].role !== "tool_results") throw new Error("Expected tool history");
  const receipts = projected[0].results[0].content.results as Record<string, unknown>[];
  assert.equal(JSON.parse(String(receipts[0].content)).report, report);
  assert.equal(receipts[1].content, undefined);
  assert.deepEqual(receipts[1].content_alias, { action_id: first.action_id, result_index: 0, json_path: ["report"] });
  assert.equal(projected[1].results[0].content.content, undefined);
  assert.deepEqual(history, original);
  assert.ok(JSON.stringify(projected).length < JSON.stringify(history).length / 2);
  const isolated = projectDependencyReadHistory(session, [history[1]]);
  if (isolated[0].role !== "tool_results") throw new Error("Expected tool history");
  assert.equal(isolated[0].results[0].content.content, report);
  const forged = { ...second, content: { ...second.content, content: "Forged source" } };
  const forgedHistory = projectDependencyReadHistory(session, [{ role: "tool_results", results: [first, forged] }]);
  if (forgedHistory[0].role !== "tool_results") throw new Error("Expected tool history");
  assert.deepEqual(forgedHistory[0].results[1], forged);
  const resumed = checkpointResumeToolHistory([persist(session, "agent_dependency_result_read", summaryRequest, (first.content.results as Record<string, unknown>[])[0]),
    persist(session, "agent_dependency_result_read", outputRequest, second.content)]);
  const replay = projectDependencyReadHistory(session, resumed.filter((message) => message.role === "tool_results"));
  assert.ok(JSON.stringify(replay).includes("content_alias"));
  let wireRequests = 0;
  await generateProviderConversationReply({ session, messages: [{ role: "user", kind: "text", content: { text: "Analyze complete upstream reports" } } as never],
    resumeToolHistory: resumed, allowedToolNames: ["agent_dependency_result_read"], fetchImpl: async (_url, request) => {
      wireRequests += 1;
      const body = JSON.parse(String(request?.body));
      assert.ok(JSON.stringify(body.messages).includes("content_alias"));
      assert.ok(JSON.stringify(body.messages).includes("final numbered section"));
      return Response.json({ model: "page-model", choices: [{ message: { role: "assistant", content: "Complete semantic analysis." }, finish_reason: "stop" }] });
    } });
  assert.equal(wireRequests, 1);
  const other = saveAgentResult({ task_id: result.task_id, agent_run_id: "different-producer-run", producer_node_id: result.producer_node_id,
    status: "completed", summary: result.summary, output: result.output, artifact_refs: [],
    verification: result.verification, error_code: null });
  consumer.node.metadata.dependency_result_bindings = { [source.node.node_id]: { result_id: other.result_id, result_digest: dependencyResultDigest(other) } };
  saveAgentDag(dag, { recovery: true });
  const changed = projectDependencyReadHistory(session, history);
  assert.deepEqual(changed, history);
});

test("similar dependency reports are not deduplicated when their final evidence differs", async () => {
  const prefix = "Shared lengthy design background. ".repeat(100);
  const { session, result } = fixture("Independent conclusions", { first: `${prefix}FIRST_FINAL_EVIDENCE`, second: `${prefix}SECOND_FINAL_EVIDENCE` });
  const requests = ["first", "second"].map((field) => ({ mode: "complete", result_id: result.result_id,
    field: "typed_output", digest: dependencyResultFieldDigest(result.typed_output), path: [field] }));
  const read = await executeConversationTool({ session, call: { id: "similar", name: "agent_dependency_result_read", arguments: { mode: "batch", requests } } });
  const projected = projectDependencyReadHistory(session, [{ role: "tool_results", results: [read] }]);
  if (projected[0].role !== "tool_results") throw new Error("Expected tool history");
  assert.deepEqual(projected[0].results[0].content, read.content);
  assert.match(JSON.stringify(projected), /FIRST_FINAL_EVIDENCE/);
  assert.match(JSON.stringify(projected), /SECOND_FINAL_EVIDENCE/);
});

test("dependency pages survive provider projection with explicit source continuation and complete extraction", async () => {
  const { session, result, summary, output } = fixture();
  for (const field of ["summary", "typed_output"] as const) {
    let args: Record<string, unknown> = { result_id: result.result_id, field,
      digest: dependencyResultContentDigest(result.summary, result.typed_output ?? result.output), page: 1, page_bytes: 128 };
    let recovered = "";
    let offset = 0;
    for (;;) {
      const read = await executeConversationTool({ session, call: { id: `${field}-${args.page}`, name: "agent_dependency_result_read", arguments: args } });
      assert.equal(read.is_error, false);
      const projected = compactToolResultContent(read.content, read.tool_name, { sessionId: session.session_id, actionId: read.action_id });
      assert.strictEqual(projected, read.content);
      assert.equal(projected.result_locator, undefined);
      assert.equal(projected.offset_bytes, offset);
      assert.equal(projected.page_protocol_version, 2);
      assert.ok(Buffer.byteLength(JSON.stringify(projected.content), "utf8") <= 16 * 1024);
      assert.ok(Buffer.byteLength(JSON.stringify(projected), "utf8") <= 20 * 1024);
      recovered += String(projected.content);
      assert.ok(Number(projected.page_count) > 1);
      if (projected.has_more === false) {
        assert.equal(projected.next_page, null);
        assert.equal(projected.next_offset_bytes, null);
        assert.equal(projected.continuation, null);
        assert.equal(projected.page, projected.page_count);
        break;
      }
      assert.equal(projected.has_more, true);
      assert.equal(projected.next_page, Number(args.page) + 1);
      assert.match(String(projected.continuation_instruction), /tool_result_read does not advance dependency pages/);
      const continuation = projected.continuation as { tool_name: string; arguments: Record<string, unknown> };
      assert.equal(continuation.tool_name, "agent_dependency_result_read");
      assert.equal(continuation.arguments.digest, dependencyResultFieldDigest(field === "summary" ? summary : output));
      args = { ...continuation.arguments, page_bytes: 65536 };
      offset = Number(projected.next_offset_bytes);
    }
    assert.equal(recovered, canonicalDependencyJson(field === "summary" ? summary : output));
    assert.deepEqual(JSON.parse(recovered), field === "summary" ? summary : output);
  }
});

test("complete and batch reads materialize exact original fields without nested Action pagination", async () => {
  const { session, result, summary, output } = fixture();
  const requests = ["summary", "typed_output"].map((field) => ({ mode: "complete", result_id: result.result_id, field,
    digest: dependencyResultFieldDigest(field === "summary" ? summary : output) }));
  const read = await executeConversationTool({ session, call: { id: "batch", name: "agent_dependency_result_read",
    arguments: { mode: "batch", requests } } });
  assert.equal(read.is_error, false, JSON.stringify(read.content));
  assert.strictEqual(compactToolResultContent(read.content, read.tool_name, { sessionId: session.session_id, actionId: read.action_id }), read.content);
  const results = read.content.results as Record<string, unknown>[];
  assert.equal(results[0].content, summary);
  assert.deepEqual(JSON.parse(String(results[1].content)), output);
  assert.ok(results.every((item) => item.complete === true && item.source_materialized_complete === true));
  const replay = await executeConversationTool({ session, call: { id: "batch-resume", name: read.tool_name,
    arguments: { mode: "batch", requests } }, reusableActionIds: [read.action_id] });
  assert.equal(replay.content.checkpoint_cached_replay, true, JSON.stringify(replay.content));
});

test("inspect distinguishes literal numbering from semantic coverage and selects exact UTF-16 references", async () => {
  const source = "# CASE-001 Alpha\nChinese 证据 😀\n## CASE-002 Beta\nExact B.\nEND-SOURCE\nCASE-002 duplicate outside scope";
  const { session, result } = fixture(source);
  const args = { mode: "inspect", result_id: result.result_id, field: "summary", digest: dependencyResultFieldDigest(source),
    numbered_sections: { prefix: "CASE-", first: 1, last: 2, width: 3, stop_marker: "\nEND-SOURCE" },
    excerpts: [{ start_marker: "## CASE-002", end_marker: "END-SOURCE", include_content: true }] };
  const read = await executeConversationTool({ session, call: { id: "inspect", name: "agent_dependency_result_read", arguments: args } });
  assert.equal(read.is_error, false, JSON.stringify(read.content));
  const sequence = read.content.sequence as Record<string, unknown>;
  assert.equal(sequence.passed, true);
  assert.equal(sequence.observed_count, 2);
  assert.match(String(sequence.evidence_scope), /not semantic coverage/);
  assert.equal(read.content.complete, undefined);
  const excerpt = (read.content.excerpts as Record<string, unknown>[])[0];
  assert.equal(excerpt.content, "## CASE-002 Beta\nExact B.\n");
  assert.equal(dependencyReferenceText(session, excerpt.source_ref as Record<string, unknown>), excerpt.content);
  for (const text of ["CASE-001 A\nCASE-003 C", "CASE-001 A\nCASE-001 Again\nCASE-002 B", "CASE-002 B\nCASE-001 A"]) {
    const next = fixture(text);
    const inspected = readAgentDependencyResult(next.session, { ...args, result_id: next.result.result_id,
      digest: dependencyResultFieldDigest(text), excerpts: undefined, numbered_sections: { prefix: "CASE-", first: 1, last: 2, width: 3 } });
    assert.equal((inspected.sequence as { passed: boolean }).passed, false);
  }
});

test("transport bounds fail explicitly without truncation and legacy original pages remain available", async () => {
  const { session, result, summary } = fixture("Long original\n".repeat(14000));
  const args = { mode: "complete", result_id: result.result_id, field: "summary", digest: dependencyResultFieldDigest(summary) };
  const read = await executeConversationTool({ session, call: { id: "large", name: "agent_dependency_result_read", arguments: args } });
  assert.equal(read.is_error, true);
  assert.equal(read.content.code, "agent_dependency_result_requires_pages");
  assert.ok(readAgentDependencyResultPage({ session, resultId: result.result_id, field: args.field, digest: args.digest, page: 1 }).has_more);
  const small = fixture("x".repeat(70000));
  const single = { ...args, result_id: small.result.result_id, digest: dependencyResultFieldDigest(small.summary) };
  assert.throws(() => readAgentDependencyResult(small.session, { mode: "batch", requests: [single, single] }), /transport limit/);
});

test("source assembly persists exact quotations, provenance and a single artifact across idempotent replay", async () => {
  const { session, result, summary, dag, consumer } = fixture();
  const selected = readAgentDependencyResult(session, { mode: "inspect", result_id: result.result_id, field: "summary",
    digest: dependencyResultFieldDigest(summary), excerpts: [{ start_marker: "upstream evidence;" }] });
  const sourceRef = (selected.excerpts as { source_ref: Record<string, unknown> }[])[0].source_ref;
  const call = { id: "assembled", name: "text_file_create", arguments: { idempotency_key: "source-assembly", output_name: "assembled.md",
    parts: [{ text: "# Analysis\n\n" }, { source_ref: sourceRef }, { text: "\n\nConclusion." }] } };
  const allowedToolNames = ["agent_dependency_result_read", "text_file_create"];
  const file = await executeConversationTool({ session, call, allowedToolNames });
  assert.equal(file.is_error, false, JSON.stringify(file.content));
  assert.equal(file.content.source_reference_count, 1);
  assert.equal(file.content.content, undefined);
  const attachments = listSessionAttachments(session.session_id);
  assert.equal(attachments.length, 1);
  assert.equal(attachments[0].metadata.generated_text_content, `# Analysis\n\n${summary}\n\nConclusion.`);
  assert.deepEqual(attachments[0].metadata.source_refs, [sourceRef]);
  const replay = await executeConversationTool({ session, call: { ...call, id: "assembled-replay" }, allowedToolNames });
  assert.equal(replay.content.idempotent_replay, true);
  assert.equal(replay.content.artifact_id, file.content.artifact_id);
  consumer.node.metadata.dependency_result_bindings = {};
  saveAgentDag(dag, { recovery: true });
  const rejectedReplay = await executeConversationTool({ session, call: { ...call, id: "revoked-replay" }, allowedToolNames });
  assert.equal(rejectedReplay.is_error, true);
  assert.equal(rejectedReplay.content.code, "agent_dependency_result_not_authorized");
  assert.equal(rejectedReplay.content.idempotent_replay, undefined);
  assert.equal(listSessionAttachments(session.session_id).length, 1);
});

test("source assembly rejects forged ranges, digests, run, workspace and reader permission before mutation", async () => {
  const { session, result, summary, dag } = fixture("Original 😀 source");
  const inspected = readAgentDependencyResult(session, { mode: "inspect", result_id: result.result_id, field: "summary",
    digest: dependencyResultFieldDigest(summary), excerpts: [{ start_marker: "Original" }] });
  const sourceRef = (inspected.excerpts as { source_ref: Record<string, unknown> }[])[0].source_ref;
  const call = (reference: Record<string, unknown>) => ({ id: "rejected", name: "text_file_create",
    arguments: { idempotency_key: "rejected", output_name: "rejected.md", parts: [{ source_ref: reference }] } });
  for (const reference of [{ ...sourceRef, sha256: "0".repeat(64) }, { ...sourceRef, end: 10 },
    { ...sourceRef, digest: `sha256:${"0".repeat(64)}` }, { ...sourceRef, result_id: "unknown" }, { ...sourceRef, start: "0" }]) {
    const file = await executeConversationTool({ session, call: call(reference) });
    assert.equal(file.is_error, true, JSON.stringify(file));
  }
  for (const restricted of [{ ...session, workspace_id: "other" }, { ...session, metadata: { ...session.metadata, parent_agent_run_id: "stale" } }]) {
    assert.equal((await executeConversationTool({ session: restricted, call: call(sourceRef) })).is_error, true);
  }
  const forbidden = await executeConversationTool({ session, call: call(sourceRef), allowedToolNames: ["text_file_create"] });
  assert.equal(forbidden.content.code, "agent_dependency_result_not_authorized");
  dag.orchestrator_binding.tool_policy.denied_tools.push("agent_dependency_result_read");
  saveAgentDag(dag, { recovery: true });
  const denied = await executeConversationTool({ session, call: call(sourceRef) });
  assert.equal(denied.content.code, "agent_dependency_result_not_authorized");
  assert.equal(listSessionAttachments(session.session_id).length, 0);
});

test("checkpoint dependency replay cannot reuse a receipt after assignment or binding revocation", async () => {
  const { session, result, summary, consumer, dag } = fixture();
  const argumentsValue = { result_id: result.result_id, field: "summary", digest: dependencyResultFieldDigest(summary), page: 1 };
  const call = { id: "before-revocation", name: "agent_dependency_result_read", arguments: argumentsValue };
  const read = await executeConversationTool({ session, call });
  assert.equal(read.is_error, false);
  consumer.task.assigned_agent_run_id = "replacement-run";
  saveAgentTask(consumer.task, { recovery: true });
  const stale = await executeConversationTool({ session, call: { ...call, id: "stale" }, reusableActionIds: [read.action_id] });
  assert.equal(stale.is_error, true);
  assert.equal(stale.content.checkpoint_cached_replay, undefined);
  consumer.task.assigned_agent_run_id = String(session.metadata.parent_agent_run_id);
  saveAgentTask(consumer.task, { recovery: true });
  consumer.node.metadata.dependency_result_bindings = {};
  saveAgentDag(dag, { recovery: true });
  const revoked = await executeConversationTool({ session, call: { ...call, id: "revoked" }, reusableActionIds: [read.action_id] });
  assert.equal(revoked.is_error, true);
  assert.equal(revoked.content.checkpoint_cached_replay, undefined);
});

test("structured report paths inspect decoded original text and source assembly retains its exact bytes", async () => {
  const text = "AC-001 Chinese 证据 😀\nAC-002 Second\nEND-SOURCE";
  const { session, result, output } = fixture("Structured report", { nested: { report: text }, other: "unrelated" });
  const args = { result_id: result.result_id, field: "typed_output", digest: dependencyResultFieldDigest(output), path: ["nested", "report"] };
  const complete = readAgentDependencyResult(session, { ...args, mode: "complete" });
  assert.equal(complete.content, text);
  const inspected = readAgentDependencyResult(session, { ...args, mode: "inspect", numbered_sections: {
    prefix: "AC-", first: 1, last: 2, width: 3, stop_marker: "\nEND-SOURCE" }, excerpts: [{ start_marker: "AC-002" }] });
  assert.equal((inspected.sequence as { passed: boolean }).passed, true);
  const sourceRef = (inspected.excerpts as { source_ref: Record<string, unknown> }[])[0].source_ref;
  const file = await executeConversationTool({ session, call: { id: "structured-file", name: "text_file_create", arguments: {
    idempotency_key: "structured-file", output_name: "structured.md", parts: [{ source_ref: sourceRef }] } } });
  assert.equal(file.is_error, false);
  assert.equal(listSessionAttachments(session.session_id)[0].metadata.generated_text_content, "AC-002 Second\nEND-SOURCE");
  for (const path of [["missing"], ["nested"], ["__proto__"], ["constructor"]]) {
    assert.throws(() => readAgentDependencyResult(session, { ...args, path, mode: "complete" }), /source field/);
  }
  const forged = await executeConversationTool({ session, call: { id: "forged-path", name: "text_file_create", arguments: {
    idempotency_key: "forged-path", output_name: "forged.md", parts: [{ source_ref: { ...sourceRef, path: ["other"] } }] } } });
  assert.equal(forged.is_error, true);
  assert.equal(listSessionAttachments(session.session_id).length, 1);
});

test("source references survive a real process restart and file replay still publishes once", () => {
  const { session, result, summary } = fixture();
  const inspected = readAgentDependencyResult(session, { mode: "inspect", result_id: result.result_id, field: "summary",
    digest: dependencyResultFieldDigest(summary), excerpts: [{ start_marker: "upstream evidence;" }] });
  const sourceRef = (inspected.excerpts as { source_ref: Record<string, unknown> }[])[0].source_ref;
  const script = `import assert from 'node:assert/strict';
    import { getSession } from './src/session-store.ts';
    import { executeConversationTool } from './src/conversation-tools.ts';
    import { listSessionAttachments } from './src/session-attachment-store.ts';
    const session = getSession(${JSON.stringify(session.session_id)});
    const call = { id: 'restart-file', name: 'text_file_create', arguments: {
      idempotency_key: 'restart-file', output_name: 'restart.md', parts: [{text:'# Restart\\n'}, {source_ref:${JSON.stringify(sourceRef)}}] } };
    const first = await executeConversationTool({session, call, allowedToolNames:['text_file_create','agent_dependency_result_read']});
    assert.equal(first.is_error, false, JSON.stringify(first));
    const replay = await executeConversationTool({session, call:{...call,id:'restart-replay'}, allowedToolNames:['text_file_create','agent_dependency_result_read']});
    assert.equal(replay.content.idempotent_replay, true);
    assert.equal(listSessionAttachments(session.session_id).length,1);
    assert.equal(listSessionAttachments(session.session_id)[0].metadata.generated_text_content, ${JSON.stringify(`# Restart\n${summary}`)});
    console.log(JSON.stringify({ok:true, artifact_id:first.content.artifact_id}));`;
  const restarted = spawnSync(process.execPath, ["--experimental-sqlite", "--import", "tsx", "--input-type=module", "-e", script], {
    cwd: new URL("../", import.meta.url), env: { ...process.env }, encoding: "utf8", timeout: 30000,
  });
  assert.equal(restarted.status, 0, restarted.stderr);
  assert.equal(JSON.parse(restarted.stdout).ok, true);
  assert.equal(listSessionAttachments(session.session_id).length, 1);
});

test("provider loop reads decoded complete source and mechanical inspection once, assembles references and closes without re-emission", async () => {
  const source = Array.from({ length: 80 }, (_, index) => `AC-${String(index + 1).padStart(3, "0")} Test\nPrecondition, action, expected result.\n`).join("") + "END-OF-P3-80-CASES";
  const { session, result, output } = fixture("Structured report", { cases_full_text: source });
  createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "Read the complete report and create assembled.md with exact original quotations." } });
  const common = { result_id: result.result_id, field: "typed_output", digest: dependencyResultFieldDigest(output), path: ["cases_full_text"] };
  const readArgs = { ...common, mode: "complete",
    numbered_sections: { prefix: "AC-", first: 1, last: 80, width: 3, stop_marker: "\nEND-OF-P3-80-CASES" },
    excerpts: [{ start_marker: "AC-076" }] };
  let requests = 0;
  const respond = (name?: string, args?: Record<string, unknown>) => Response.json({ model: "page-model", choices: [{
    message: { role: "assistant", content: name ? "" : "The saved file is ready.",
      ...(name ? { tool_calls: [{ id: `loop-${requests}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] } : {}) },
    finish_reason: name ? "tool_calls" : "stop" }], usage: { prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 50 }, completion_tokens_details: { reasoning_tokens: 5 } } });
  const reply = await generateProviderConversationReply({ session, messages: listSessionMessages(session.session_id),
    allowedToolNames: ["agent_dependency_result_read", "text_file_create"], fetchImpl: async (_url, init) => {
      requests += 1;
      if (requests === 1) return respond("agent_dependency_result_read", readArgs);
      const body = JSON.parse(String(init?.body)) as { messages: Array<{ role: string; content: string }> };
      const receipt = JSON.parse(body.messages.filter((message) => message.role === "tool").at(-1)!.content);
      assert.equal(receipt.compacted, undefined);
      if (requests === 2) {
        assert.equal(receipt.content, source);
        assert.deepEqual(receipt.path, ["cases_full_text"]);
        assert.equal(receipt.sequence.passed, true);
        return respond("text_file_create", { idempotency_key: "loop-file", output_name: "assembled.md",
          parts: [{ text: "# Coverage\n\n80 numbered cases.\n\n" }, { source_ref: receipt.excerpts[0].source_ref }] });
      }
      assert.equal(receipt.source_reference_count, 1);
      assert.equal(receipt.content, undefined);
      assert.equal(JSON.parse(body.messages.find((message) => message.role === "tool")!.content).content, source);
      return respond();
    } });
  assert.equal(requests, 3);
  assert.equal(reply.evidence.completion_contract.status, "satisfied");
  const rounds = reply.evidence.round_timings!;
  assert.equal(rounds.length, 3);
  assert.ok(rounds.every((round) => round.cache_read_tokens === 50 && round.reasoning_tokens === 5));
  assert.equal(rounds[0].context_cost!.categories.dependency_results.utf8_bytes, 0);
  assert.ok(rounds[1].context_cost!.categories.dependency_results.utf8_bytes > Buffer.byteLength(source));
  assert.equal(rounds[2].context_cost!.categories.dependency_results.utf8_bytes, rounds[1].context_cost!.categories.dependency_results.utf8_bytes);
  assert.equal(listSessionAttachments(session.session_id).length, 1);
  assert.equal(listSessionAttachments(session.session_id)[0].metadata.generated_text_content,
    `# Coverage\n\n80 numbered cases.\n\n${source.slice(source.indexOf("AC-076"))}`);
});

test("long dependency manifests omit repeated previews, discover exact decoded paths and still resolve original content", () => {
  const source = "Chinese 原文 😀\n".repeat(1600) + "FINAL_SOURCE";
  const { session, dag, consumer, output, result, summary } = fixture(JSON.stringify({ report: source }), { evidence: [{ result: source }] });
  const bundle = dependencyResultBundle(dag, consumer.node);
  const projected = bundle.dependencies[0].result!;
  const manifest = projected.typed_output as { value: string; content_digest: string; text_paths: Array<{ path: string[] }> };
  assert.equal(manifest.value, "");
  assert.equal((projected.summary as unknown as { value: string }).value, "");
  assert.deepEqual(manifest.text_paths[0].path, ["evidence", "0", "result"]);
  assert.equal(manifest.content_digest, dependencyResultFieldDigest(output));
  assert.ok(Buffer.byteLength(JSON.stringify(bundle)) < 3000);
  assert.equal(readAgentDependencyResult(session, { mode: "complete", result_id: result.result_id, field: "typed_output",
    digest: manifest.content_digest, path: manifest.text_paths[0].path }).content, source);
  assert.equal(readAgentDependencyResult(session, { mode: "complete", result_id: result.result_id, field: "summary",
    digest: dependencyResultFieldDigest(summary) }).content, summary);
});

test("prompt dependency manifest removes duplicate bodies without removing readable sources", async () => {
  const source = "Full source with the final tail. ".repeat(250) + "FINAL-MANIFEST-TAIL";
  const summary = "Worker conclusion: use the pinned source.";
  const { session, dag, consumer, result, output } = fixture(summary, { report: source, status: "verified" });
  const manifest = dependencyResultManifestBundle(dag, consumer.node);
  assert.equal(manifest.input_mode, "manifest");
  const dependency = manifest.dependencies[0]!.result!;
  const summaryMarker = dependency.summary as unknown as { truncated: boolean; content_digest: string; value: string };
  const typedMarker = dependency.typed_output as unknown as { truncated: boolean; content_digest: string; text_paths: Array<{ path: string[] }> };
  assert.equal(summaryMarker.truncated, true);
  assert.equal(summaryMarker.value, "");
  assert.equal(summaryMarker.content_digest, dependencyResultFieldDigest(summary));
  assert.equal(typedMarker.truncated, true);
  assert.equal(typedMarker.content_digest, dependencyResultFieldDigest(output));
  assert.deepEqual(typedMarker.text_paths[0]!.path, ["report"]);
  assert.ok(Buffer.byteLength(JSON.stringify(manifest), "utf8") < 12_000);

  const read = await executeConversationTool({ session, call: { id: "manifest-read", name: "agent_dependency_result_read", arguments: {
    mode: "complete", result_id: result.result_id, field: "typed_output", digest: typedMarker.content_digest, path: ["report"],
  } } });
  assert.equal(read.is_error, false, JSON.stringify(read));
  assert.equal(read.content.content, source);
});

test("eight citation-heavy dependencies fit the inline manifest and every paged directory is readable", async () => {
  const { session, dag, consumer, source } = fixture();
  const binding = consumer.task.binding_snapshot;
  const originalSources = new Map<string, Array<{ label: string; source_id: string; kind: string; url: string; title: string; retrieved_at: string; usability: string }>>();
  consumer.node.depends_on = [];
  consumer.node.metadata.dependency_result_bindings = {};
  for (let index = 0; index < 8; index += 1) {
    const producer = index === 0 ? source : addAgentDagTask({ dag, name: `City ${index}`, objective: "Find official sources", binding, idempotencyKey: `city-${index}` });
    const action = persist(session, "web_search", { query: `City ${index}` }, {
      search_status: "results",
      results: Array.from({ length: 12 }, (_, row) => ({
        url: `https://stats.fixture.invalid/${index}/${row}/${"official-release-".repeat(18)}`, title: "正式发布".repeat(70),
      })),
    });
    const { sources } = registerWebSources({ session, action });
    assert.equal(sources.length, 12);
    const summary = `City ${index}: ${"官方统计。".repeat(900)}`;
    const result = saveAgentResult({ task_id: producer.task.task_id, agent_run_id: `city-run-${index}`, producer_node_id: producer.node.node_id,
      producer_task_id: producer.task.task_id, status: "completed", summary, output: { text: summary },
      artifact_refs: [], evidence_refs: sources.map(row => `web-source:${row.source_id}`),
      verification: { status: "verified", reviewer_agent_run_id: null, evidence: {} }, error_code: null });
    originalSources.set(result.result_id, sources.map(({ label, source_id, kind, url, title, retrieved_at, usability }) => ({
      label, source_id, kind, url, title, retrieved_at, usability,
    })));
    consumer.node.depends_on.push(producer.node.node_id);
    (consumer.node.metadata.dependency_result_bindings as Record<string, unknown>)[producer.node.node_id] = {
      result_id: result.result_id, result_digest: dependencyResultDigest(result),
    };
  }
  saveAgentDag(dag, { recovery: true });

  const manifest = dependencyResultManifestBundle(dag, consumer.node);
  assert.equal(manifest.dependencies.length, 8);
  assert.ok(Buffer.byteLength(JSON.stringify(manifest)) <= MAX_DEPENDENCY_RESULT_BUNDLE_BYTES);
  let paged = 0;
  for (const { result, result_binding } of manifest.dependencies) {
    assert.ok(result && "sources" in result && result.result_id && result_binding);
    const expected = originalSources.get(result.result_id)!;
    if (!result.sources_manifest) {
      assert.deepEqual(result.sources, expected);
      continue;
    }
    paged += 1;
    const { content_digest: digest, source_count } = result.sources_manifest;
    assert.equal(source_count, expected.length);
    assert.equal(digest, dependencyResultFieldDigest(expected));
    assert.deepEqual(result.sources, []);
    let page = 1;
    let directory = "";
    do {
      const read = await executeConversationTool({ session, call: { id: `citation-directory-${paged}-${page}`, name: "agent_dependency_result_read", arguments: {
        mode: "page", result_id: result_binding.result_id, field: "sources", digest, page,
      } } });
      assert.equal(read.is_error, false, JSON.stringify(read));
      directory += String(read.content.content);
      page = Number(read.content.next_page || 0);
    } while (page);
    assert.deepEqual(JSON.parse(directory), expected);
    assert.throws(() => readAgentDependencyResultPage({ session, resultId: result_binding.result_id, field: "sources", digest: result.content_digest, page: 1 }),
      { code: "agent_dependency_result_digest_mismatch" });
  }
  assert.ok(paged > 0);
});

test("wide manifests keep all minimum references above the inline target", () => {
  const { dag, consumer } = fixture();
  const manifest = dependencyResultManifestBundle(dag, consumer.node);
  const template = manifest.dependencies[0]!;
  manifest.dependencies = Array.from({ length: 40 }, (_, index) => ({
    ...structuredClone(template), node_id: `node-${index}`, node_name: `Source ${index}`,
  }));
  const projected = limitDependencyResultBundle(manifest);
  assert.ok(Buffer.byteLength(JSON.stringify(projected)) > MAX_DEPENDENCY_RESULT_BUNDLE_BYTES);
  assert.equal(new Set(projected.dependencies.map(dependency => dependency.node_id)).size, 40);
  assert.equal(projected.dependencies[39]!.result_binding?.result_id, template.result_binding?.result_id);
});

test("capability discovery batches exact IDs within current authority without a broad catalog response", async () => {
  const { session } = fixture();
  const read = await executeConversationTool({ session, call: { id: "exact-capabilities", name: "agent_capabilities",
    arguments: { capability_ids: ["agent_dependency_result_read", "agent_task_context_read", "unavailable-secret-tool"] } } });
  assert.equal(read.is_error, false, JSON.stringify(read));
  assert.deepEqual((read.content.capabilities as Array<{ capability_id: string }>).map((item) => item.capability_id).sort(),
    ["agent_dependency_result_read", "agent_task_context_read"]);
  assert.equal(read.content.count, 2);
});

test("context attribution counts retained fragments once, includes reasoning, and never records source text", () => {
  const prior = [{ role: "assistant" as const, content: "Answer", reasoningContent: "私密思考" }];
  const measured = conversationContextCost([...prior, ...prior], prior, (text) => text.length);
  assert.equal(measured.retained_history_utf8_bytes * 2, measured.history_utf8_bytes);
  assert.ok(measured.categories.assistant_history.utf8_bytes > 12);
  assert.doesNotMatch(JSON.stringify(measured), /Answer|私密思考/);
});

test("reader schemas reject ambiguous modes and file schemas require exactly one content source", async () => {
  const { session, result, summary } = fixture();
  const base = { result_id: result.result_id, field: "summary", digest: dependencyResultFieldDigest(summary) };
  for (const args of [{ ...base, mode: "complete", page: 1 }, { ...base, mode: "inspect", requests: [] },
    { mode: "batch", requests: [{ ...base, mode: "batch", requests: [] }] }, { ...base, mode: "complete", field: "secret" }]) {
    assert.equal((await executeConversationTool({ session, call: { id: "bad-reader", name: "agent_dependency_result_read", arguments: args } })).is_error, true);
  }
  for (const args of [{ content: "Text", parts: [{ text: "Text" }] }, { parts: [{ text: "Text", source_ref: {} }] }, { parts: [{ text: " " }] }]) {
    assert.equal((await executeConversationTool({ session, call: { id: "bad-file", name: "text_file_create",
      arguments: { idempotency_key: "bad-file", output_name: "bad.md", ...args } } })).is_error, true);
  }
  assert.equal(listSessionAttachments(session.session_id).length, 0);
});

test("bounded verified task-context pages and checkpoint read evidence avoid nested pagination", async () => {
  const { session, dag, consumer } = fixture();
  const inputs = { report: "\u0000\n\"\\".repeat(9000), tail: "COMPLETE_TASK_INPUT" };
  taskContextPrompt(dag, consumer.task, inputs, { goal: "Read inputs" });
  const contextRef = (consumer.task.context.execution_context_snapshot as { content_digest: string }).content_digest;
  let offset: number | null = 0;
  let recovered = "";
  while (offset !== null) {
    const args: { context_ref: string; offset: number; max_chars: number } = { context_ref: contextRef, offset, max_chars: 16000 };
    const read = await executeConversationTool({ session, call: { id: `context-${offset}`, name: "agent_task_context_read", arguments: args } });
    assert.equal(read.is_error, false);
    const expected: Record<string, unknown> = { ok: true, ...readAgentTaskContext(session, args) };
    assert.deepEqual(read.content, expected);
    const locator = { sessionId: session.session_id, actionId: read.action_id };
    assert.strictEqual(compactToolResultContent(read.content, read.tool_name, locator), read.content);
    const replay = await executeConversationTool({ session, call: { id: `replay-${offset}`, name: read.tool_name, arguments: args }, reusableActionIds: [read.action_id] });
    assert.equal(replay.content.checkpoint_cached_replay, true);
    assert.strictEqual(compactToolResultContent(replay.content, replay.tool_name, locator), replay.content);
    recovered += String(read.content.content);
    offset = read.content.next_offset as number | null;
  }
  assert.deepEqual(JSON.parse(recovered), { state_input: inputs, mission_inputs: { goal: consumer.task.objective } });
});

test("tool-name spoofing, altered or oversized receipts, failed actions and wrong sessions cannot bypass compaction", () => {
  const { session, result } = fixture();
  const args = { result_id: result.result_id, field: "summary", digest: dependencyResultFieldDigest(result.summary), page: 1 };
  const page = readAgentDependencyResultPage({ session, resultId: result.result_id, ...args });
  const action = persist(session, "agent_dependency_result_read", args, page);
  const locator = { sessionId: session.session_id, actionId: action.action_id };
  const compacted = (content: Record<string, unknown>, toolName = "agent_dependency_result_read", suppliedLocator = locator) => {
    const projected = compactToolResultContent(content, toolName, suppliedLocator);
    assert.equal(projected.compacted, true);
    assert.ok(Buffer.byteLength(JSON.stringify(projected), "utf8") <= 5 * 1024);
  };
  compacted(page, "agent_dependency_result_read", { sessionId: session.session_id, actionId: "missing" });
  compacted(page, "workspace_search");
  compacted({ ...page, content: "invented".repeat(5000) });
  compacted(page, "agent_dependency_result_read", { ...locator, sessionId: createSession({ title: "Other" }).session_id });
  for (const content of [{ ...page, content: "x".repeat(100_000) }, { ...page, next_page: 99 }, { ...page, digest: `sha256:${"0".repeat(64)}` }]) {
    const forged = persist(session, "agent_dependency_result_read", args, content);
    compacted(content, "agent_dependency_result_read", { ...locator, actionId: forged.action_id });
  }
  const failed = persist(session, "agent_dependency_result_read", args, page, "failed_read");
  compacted(page, "agent_dependency_result_read", { ...locator, actionId: failed.action_id });
});

test("current source authorization is required even for a matching successful persisted receipt", () => {
  const { session, dag, consumer, result } = fixture();
  const args = { result_id: result.result_id, field: "summary", digest: dependencyResultFieldDigest(result.summary), page: 1 };
  const page = readAgentDependencyResultPage({ session, resultId: result.result_id, ...args });
  const action = persist(session, "agent_dependency_result_read", args, page);
  consumer.node.metadata.dependency_result_bindings = {};
  saveAgentDag(dag, { recovery: true });
  assert.equal(compactToolResultContent(page, "agent_dependency_result_read", { sessionId: session.session_id, actionId: action.action_id }).compacted, true);
});

test("dependency schema documents the fixed grid and same-tool continuation", () => {
  const { session } = fixture();
  const definition = getConversationToolDefinitions("default", undefined, session).find((tool) => tool.name === "agent_dependency_result_read")!;
  assert.ok(definition);
  assert.match(definition.description, /Legacy pages are fixed 16 KiB/);
  assert.match(definition.description, /has_more and continuation.arguments/);
  assert.match(definition.description, /tool_result_read does not advance dependency pages/);
});

test("provider continuation receives both source pages directly rather than Action result locators", async () => {
  const { session, result, summary } = fixture();
  createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "Read the complete upstream report and return its final section." } });
  const firstArgs = { result_id: result.result_id, field: "summary", digest: dependencyResultFieldDigest(summary), page: 1 };
  let requests = 0;
  let recovered = "";
  const reply = (args?: Record<string, unknown>) => Response.json({ model: "page-model", choices: [{
    message: { role: "assistant", content: args ? "" : "The final section is FINAL_SECTION_MUST_BE_READ.",
      ...(args ? { tool_calls: [{ id: `source-${requests}`, type: "function", function: {
        name: "agent_dependency_result_read", arguments: JSON.stringify(args),
      } }] } : {}) }, finish_reason: args ? "tool_calls" : "stop",
  }], usage: { prompt_tokens: 10, completion_tokens: 10 } });
  await generateProviderConversationReply({ session, messages: listSessionMessages(session.session_id),
    allowedToolNames: ["agent_dependency_result_read"], requiredToolName: "agent_dependency_result_read", fetchImpl: async (_url, init) => {
      requests += 1;
      if (requests === 1) return reply(firstArgs);
      const body = JSON.parse(String(init?.body)) as { messages: Array<{ role: string; content: string }> };
      const receipt = JSON.parse(body.messages.filter((message) => message.role === "tool").at(-1)!.content) as Record<string, unknown>;
      assert.equal(receipt.result_locator, undefined);
      assert.equal(receipt.compacted, undefined);
      assert.equal(receipt.page, requests - 1);
      recovered += String(receipt.content);
      if (receipt.has_more === true) return reply((receipt.continuation as { arguments: Record<string, unknown> }).arguments);
      assert.equal(receipt.next_page, null);
      assert.equal(JSON.parse(recovered), summary);
      return reply();
    } });
  assert.equal(requests, 3);
  assert.equal(JSON.parse(recovered), summary);
});

test("recovery projects registry receipts while retaining authorized complete dependency evidence", async () => {
  const summary = "required evidence;".repeat(600) + "RECOVERY_SOURCE_TAIL";
  const { session, result } = fixture(summary);
  const registry = persist(session, "agent_list", {}, { ok: true, agents: Array.from({ length: 250 }, (_, index) => ({
    agent_id: `logical-${index}`, name: `Specialist ${index}`, published_version: 1,
    tool_policy: { allowed_tools: Array.from({ length: 100 }, (_, toolIndex) => `tool-${toolIndex}`) },
    description: "registry details".repeat(100),
  })) });
  const args = { mode: "complete", result_id: result.result_id, field: "summary", digest: dependencyResultFieldDigest(summary) };
  const source = persist(session, "agent_dependency_result_read", args, readAgentDependencyResult(session, args));
  const sourceReplay = { ...source.result!, checkpoint_evidence: true };
  assert.strictEqual(compactToolResultContent(sourceReplay, "agent_dependency_result_read",
    { sessionId: session.session_id, actionId: source.action_id }), sourceReplay);
  assert.equal(compactToolResultContent({ ...sourceReplay, injected: "untrusted" }, "agent_dependency_result_read",
    { sessionId: session.session_id, actionId: source.action_id }).compacted, true);
  createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "Read the saved evidence and state its final marker." } });
  const history = checkpointResumeToolHistory([registry, source]);
  const originalBytes = Buffer.byteLength(JSON.stringify(history));
  let requests = 0;
  const reply = await generateProviderConversationReply({ session, messages: listSessionMessages(session.session_id),
    resumeToolHistory: history, toolsEnabled: false, fetchImpl: async (_url, init) => {
      requests += 1;
      const body = JSON.parse(String(init?.body)) as { messages: Array<{ role: string; content: string }> };
      const evidenceMessages = body.messages.filter((message) => message.content?.startsWith("Persisted checkpoint evidence"));
      assert.equal(evidenceMessages.length, 2);
      const registryProjection = JSON.parse(evidenceMessages[0]!.content.slice(evidenceMessages[0]!.content.indexOf("\n") + 1))[0].content;
      assert.equal(registryProjection.compacted, true);
      assert.equal(registryProjection.result_locator.action_id, registry.action_id);
      assert.equal(registryProjection.result_locator.read_tool, "tool_result_read");
      assert.ok(Buffer.byteLength(JSON.stringify(body.messages)) < originalBytes / 4);
      assert.ok(evidenceMessages[1]!.content.includes(summary));
      assert.deepEqual(history, checkpointResumeToolHistory([registry, source]));
      return Response.json({ model: "page-model", choices: [{ message: { role: "assistant", content: "The verified final marker is RECOVERY_SOURCE_TAIL." },
        finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 10 } });
    } });
  assert.equal(requests, 1);
  assert.ok(reply.evidence.provider_attempt_id);
  assert.equal(reply.evidence.completion_contract.status, "satisfied");
});

test("exact deferred tool names can be discovered without repeated fuzzy searches", async () => {
  const { session } = fixture();
  const found = await executeConversationTool({ session, allowedToolNames: ["tool_search"],
    toolSearchAllowedNames: ["tool_search", "agent_dependency_result_read"],
    call: { id: "exact-discovery", name: "tool_search", arguments: { query: "agent_dependency_result_read" } } });
  assert.equal(found.is_error, false);
  assert.deepEqual((found.content.matches as Array<{ name: string }>).map((item) => item.name), ["agent_dependency_result_read"]);
});

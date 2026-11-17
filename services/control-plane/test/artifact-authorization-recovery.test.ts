import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AgentDagRunner } from "../src/agent-dag-runner.js";
import { agentDagBlockedReport } from "../src/agent-dag-coordination.js";
import { runArtifactWorker } from "../src/artifact-worker-runner.js";
import { addAgentDagTask, createAgentDag, getAgentDag, getAgentTask, listAgentDagGates, resolveAgentDagGate, saveAgentDag } from "../src/agent-orchestration-store.js";
import { createAgentBindingSnapshot, listWorkflowAgentRuns, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { listConversationActions } from "../src/conversation-action-store.js";
import { ConversationToolError } from "../src/conversation-tools.js";
import { artifactRecoveryContractDigest, canResumePreparedArtifact, preparedArtifactAction } from "../src/conversation-artifact-recovery.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSession, saveSession } from "../src/session-store.js";
import { registerWorkspaceBinding } from "../src/workspace-binding-store.js";
import { resetTestRoot, startTestServer } from "./helpers.js";

test("DAG PDF approval timeout resumes saved Markdown without another model request", { timeout: 30_000 }, async t => {
  resetTestRoot();
  const connection = upsertProviderConnection({ connection_id: "artifact-retry", name: "Fixture", agent_runtime: "codex", provider: "deepseek",
    protocol: "openai-compatible", base_url: "https://fixture.invalid", models: ["fixture"], default_model: "fixture",
    credential_source: "managed", api_key: "fixture-key", status: "active", metadata: {} });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "fixture", duration_ms: 1, model: "fixture" });
  upsertAgentDefinition({ agentId: "artifact-retry-agent", name: "Artifact Agent", createdBy: "test", version: {
    role: "worker", model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "fixture", allow_runtime_override: false },
    tool_policy: { allowed_tools: ["pdf_create"], denied_tools: [], max_tool_rounds: 8 },
  } });
  const binding = createAgentBindingSnapshot({ agentId: "artifact-retry-agent" });
  const owner = createSession({ initial_message: "Create report.pdf from supplied notes without web research", provider_connection_id: connection.connection_id, model: "fixture" });
  owner.metadata = { ...owner.metadata, autonomy_mode: "review_first" }; saveSession(owner);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "mate-pdf-retry-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  registerWorkspaceBinding({ workspaceId: "default", sessionId: owner.session_id, desktopInstanceId: "fixture", capabilityId: "task", rootPath: directory, access: "sandbox-write", scope: "session" });
  const markdown = "# Immutable report\n\nPrepared once, reused after authorization.\n";
  let models = 0, workers = 0, approvals = 0;
  const liveWorker = process.env.MY_MATE_ARTIFACT_RECOVERY_REAL_WORKER === "1";
  const server = await startTestServer({ conversation: { fetchImpl: async () => {
    models += 1;
    assert.equal(models, 1, "approval recovery must never re-synthesize the report");
    const call = { index: 0, id: "render-pdf", type: "function", function: { name: "pdf_create", arguments: JSON.stringify({
      idempotency_key: "immutable-pdf", output_name: "report.pdf", title: "Report", content_markdown: markdown }) } };
    return new Response(`data: ${JSON.stringify({ model: "fixture", choices: [{ delta: { tool_calls: [call] }, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
  } }, artifactWorker: { run: async input => {
    workers += 1; assert.equal(input.content, markdown);
    if (liveWorker) return runArtifactWorker(input);
    const content = Buffer.from("%PDF-1.4\n% isolated fixture, not a live PDF acceptance\n%%EOF\n");
    return { outputName: input.outputName, mimeType: "application/pdf", content, extractedText: markdown, previewPdf: null,
      sha256: createHash("sha256").update(content).digest("hex"), workerVersion: "fixture", validation: { page_count: 1 } };
  } } });
  try {
    const dag = createAgentDag({ workspaceId: "default", sessionId: owner.session_id, idempotencyKey: "artifact-retry", title: "PDF retry", objective: owner.current_goal!, orchestratorBinding: binding, createdBy: "test", policy: { max_total_agent_runs: 8 } });
    addAgentDagTask({ dag, name: "PDF", objective: "Generate report.pdf from the supplied notes, no web research.", binding,
      allowedTools: ["pdf_create"], expectedOutput: { deliverable_labels: ["report.pdf"] }, idempotencyKey: "pdf" });
    saveAgentDag(dag);
    const runner = new AgentDagRunner({ turnHandler: server.app.locals.streamConversationTurn, desktopCapabilityHandler: async () => {
      approvals += 1;
      throw new ConversationToolError("desktop_capability_timeout", "Desktop approval expired.");
    } });
    const blocked = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
    assert.equal(blocked.status, "waiting_human");
    const gate = listAgentDagGates("default", dag.dag_id).find(g => g.status === "pending")!;
    assert.equal(gate.category, "artifact_authorization");
    assert.match(gate.prompt, /prepared report is saved/iu);
    assert.equal(workers, 0);
    const prior = listWorkflowAgentRuns("default", dag.dag_id)[0]!;
    const node = getAgentDag("default", dag.dag_id)!.nodes[0]!;
    const task = getAgentTask("default", node.task_id)!;
    const action = preparedArtifactAction(prior.session_id!)!;
    const legacy = { ...prior, metadata: { ...prior.metadata } }; delete legacy.metadata.artifact_recovery_contract_digest;
    assert.equal(canResumePreparedArtifact({ task, node, previousRun: legacy, action, digest: "legacy" }), true);
    assert.equal(canResumePreparedArtifact({ task, node, previousRun: legacy, action, digest: "legacy", steering: "Change the report to French" }), false);
    const changed = { ...task, objective: "Write a different report" };
    assert.equal(canResumePreparedArtifact({ task: changed, node, previousRun: prior, action, digest: artifactRecoveryContractDigest(changed, node) }), false);
    assert.equal(canResumePreparedArtifact({ task, node, previousRun: prior, action: { ...action, arguments: { ...action.arguments, content_markdown: "tampered" } }, digest: String(prior.metadata.artifact_recovery_contract_digest) }), false);
    owner.metadata.autonomy_mode = "autopilot"; saveSession(owner);
    resolveAgentDagGate({ workspaceId: "default", gateId: gate.gate_id, approved: true, response: { decision: "continue" }, resolvedBy: "fixture" });
    const completed = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
    assert.equal(completed.status, "completed", JSON.stringify(getAgentDag("default", dag.dag_id)?.nodes.map(n => n.metadata.completion_contract_issues)));
    assert.equal(models, 1); assert.equal(workers, 1); assert.equal(approvals, 1);
    const runs = listWorkflowAgentRuns("default", dag.dag_id);
    assert.ok(runs.some(run => run.metadata.resumed_artifact_action_id));
    const actions = runs.flatMap(run => run.session_id ? listConversationActions(run.session_id) : []);
    assert.ok(actions.some(action => action.tool_name === "pdf_create" && action.status === "succeeded"));
    const completedDag = getAgentDag("default", dag.dag_id)!;
    const qualityHold = { ...completedDag, status: "waiting_human" as const, nodes: completedDag.nodes.map(node => ({ ...node, status: "blocked" as const,
      metadata: { ...node.metadata, recovery_reason: "web_evidence_unusable" } })) };
    const notice = agentDagBlockedReport(qualityHold)!;
    assert.match(notice.text, /缺少可核验的网页来源/u);
    assert.doesNotMatch(notice.text, /Desktop approval expired|pdf_create 调用失败/u);
    if (liveWorker) {
      const action = actions.find(item => item.tool_name === "pdf_create" && item.status === "succeeded")!;
      const downloaded = await fetch(`${server.baseUrl}${action.result!.download_url}`);
      assert.equal(downloaded.status, 200);
      const pdf = Buffer.from(await downloaded.arrayBuffer());
      assert.equal(pdf.subarray(0, 5).toString(), "%PDF-");
      const evidenceDir = path.resolve("../../output/dag-approval-recovery/2026-11-12");
      fs.mkdirSync(evidenceDir, { recursive: true });
      fs.writeFileSync(path.join(evidenceDir, "real-worker-recovered-report.pdf"), pdf);
      fs.writeFileSync(path.join(evidenceDir, "real-worker-recovery.json"), JSON.stringify({
        model_mode: "deterministic HTTP fixture", artifact_worker: "real Docker worker", dag_status: completed.status,
        model_requests: models, worker_runs: workers, approval_attempts: approvals, downloaded_bytes: pdf.length,
        sha256: createHash("sha256").update(pdf).digest("hex"), generated_at: new Date().toISOString(),
      }, null, 2));
    }
  } finally { await server.close(); }
});

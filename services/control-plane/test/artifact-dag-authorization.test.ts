import assert from "node:assert/strict";
import test from "node:test";
import { AgentDagRunner } from "../src/agent-dag-runner.js";
import { getAgentTask, createAgentDagGate, resolveAgentDagGate, saveAgentDag, saveAgentTask } from "../src/agent-orchestration-store.js";
import { createAgentBindingSnapshot } from "../src/agent-runtime-store.js";
import { executeConversationTool, recoverFilteredDagArtifactTools } from "../src/conversation-tools.js";
import { getDagProposal, updateDagProposal } from "../src/dag-proposal-store.js";
import { compileDagProposalToAgentDag } from "../src/orchestration-protocol.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSession, getSession, saveSession } from "../src/session-store.js";
import { createSessionMessage } from "../src/session-message-store.js";
import { resetTestRoot } from "./helpers.js";

for (const mode of ["confirmed", "confirmed-assisted", "confirmed-chinese-delivery", "confirmed-filtered-retry", "unconfirmed", "review-first", "child-review-first", "wrong-run", "unrequested-format"] as const) {
  test(`isolated artifact generation derives only its confirmed Task grant: ${mode}`, async () => {
    resetTestRoot();
    const connection = upsertProviderConnection({ connection_id: "artifact-dag", name: "Artifact DAG", agent_runtime: "glm",
      protocol: "openai-compatible", base_url: "https://fixture.invalid/v1", models: ["fixture"], default_model: "fixture",
      api_key: "fixture-key", status: "active" });
    recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(),
      model: "fixture", duration_ms: 1, detail: "fixture" });
    const parent = createAgentBindingSnapshot({ providerConnectionId: connection.connection_id });
    parent.tool_policy.allowed_tools = ["dag_propose", "pdf_create", "agent_dependency_result_read"];
    parent.autonomy_ceiling = "autopilot";
    const session = createSession({ initial_message: mode === "confirmed-chinese-delivery" ? "创建DAG工作流：先处理笔记，再独立生成PDF。请先给可审阅提案，批准后执行。最终必须真实交付可下载 report.pdf。PDF节点通过pdf_create创建PDF。不联网，无需项目目录，不能用文字替代PDF。" : "Create a Workflow: return the supplied note, then generate report.pdf for download.",
      provider_connection_id: connection.connection_id, model: "fixture" });
    session.metadata = { ...session.metadata, agent_binding_snapshot: parent, autonomy_mode: mode === "confirmed-assisted" ? "assisted" : "autopilot" };
    saveSession(session);
    createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: session.current_goal } });
    const proposed = await executeConversationTool({ session, call: { id: "proposal", name: "dag_propose", arguments: {
      title: "Note to PDF", objective: session.current_goal, idempotency_key: "note-to-pdf",
      nodes: [
        { node_id: "note", name: "Note", kind: "agent_task", objective: "Return the supplied note: verified content.", role: "worker", depends_on: [], capabilities: { tools: [], skills: [], plugins: [] } },
        { node_id: "pdf", name: "PDF", kind: "agent_task", objective: "Create downloadable report.pdf from the upstream note.", role: "worker", depends_on: ["note"], capabilities: { tools: ["pdf_create", "agent_dependency_result_read"], skills: [], plugins: [] }, output_contract: { expected_artifacts: ["report.pdf"] } },
      ],
    } } });
    assert.equal(proposed.is_error, false, JSON.stringify(proposed.content));
    const proposalId = (proposed.content.proposal as { proposal_id: string }).proposal_id;
    const proposal = getDagProposal(session.session_id, proposalId)!;
    const dag = compileDagProposalToAgentDag({ workspaceId: "default", proposal, orchestratorBinding: parent, createdBy: "test" });
    updateDagProposal(session.session_id, proposalId, current => ({ ...current, status: mode === "unconfirmed" ? "review_ready" : "confirmed",
      compiled_agent_dag_id: dag.dag_id, confirmed_by: "test-user", confirmed_at: new Date().toISOString() }));
    if (mode === "confirmed-filtered-retry") {
      const node = dag.nodes.find(node => node.name === "PDF")!;
      const task = getAgentTask("default", node.task_id)!;
      node.metadata.artifact_route_filtered = true;
      task.permission_ceiling.allowed_tools = [];
      dag.status = "running"; saveAgentDag(dag);
      const gate = createAgentDagGate({ dag, node, task, config: { gate_type: "input", category: "completion_contract", auto_resume: false, prompt: "PDF tool was filtered", input_schema: { type: "object", properties: {} } } });
      task.status = "running"; saveAgentTask(task);
      task.status = "blocked"; saveAgentTask(task);
      node.status = "blocked";
      node.metadata.completion_limit_gate_id = gate.gate_id;
      dag.status = "waiting_human"; saveAgentDag(dag, { recovery: true });
      assert.deepEqual(recoverFilteredDagArtifactTools(dag, task, node), ["pdf_create"]);
      const denied = structuredClone(task);
      denied.binding_snapshot.tool_policy.denied_tools.push("pdf_create");
      assert.deepEqual(recoverFilteredDagArtifactTools(dag, denied, node), []);
      const narrowed = structuredClone(node);
      narrowed.metadata.definition_node_id = "note";
      assert.deepEqual(recoverFilteredDagArtifactTools(dag, task, narrowed), [], "explicit empty request stays empty");
      resolveAgentDagGate({ workspaceId: "default", gateId: gate.gate_id, approved: true, response: { decision: "continue" }, resolvedBy: "test-user" });
    }
    let calls = 0;
    let checked = false;
    let diagnostic: unknown;
    const runner = new AgentDagRunner({ turnHandler: async input => {
      const child = getSession(input.sessionId)!;
      if (getAgentTask("default", String(child.metadata.agent_task_id))?.permission_ceiling.allowed_tools.includes("pdf_create")) {
        checked = true;
        if (mode === "review-first") { const owner = getSession(session.session_id)!; owner.metadata.autonomy_mode = "review_first"; saveSession(owner); }
        if (mode === "child-review-first") child.metadata.autonomy_mode = "review_first";
        if (mode === "wrong-run") child.metadata.parent_agent_run_id = "unrelated-run";
        if (mode === "unrequested-format") { const owner = getSession(session.session_id)!; owner.current_goal = "Return a text note only."; saveSession(owner); }
        const result = await executeConversationTool({ session: child, allowedToolNames: ["pdf_create"],
          call: { id: "pdf", name: "pdf_create", arguments: { idempotency_key: "pdf", output_name: "report.pdf", title: "Report", content_markdown: "# Report\nVerified content." } },
          createPdfArtifact: async () => { calls++; return { ok: true, artifact_id: "test-artifact", download_url: "/test-download" }; } });
        diagnostic = { result, child_mode: child.metadata.autonomy_mode, owner_mode: getSession(session.session_id)?.metadata.autonomy_mode };
        assert.equal(result.is_error, !mode.startsWith("confirmed"), JSON.stringify(result.content));
        if (mode.startsWith("confirmed")) { assert.equal(result.content.authorization_source, "confirmed_dag"); assert.equal(result.content.proposal_id, proposalId); }
        else assert.match(String(result.content.code), /desktop_.*(?:unavailable|unattested)/u);
      }
      return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: "Verified content returned." } }) };
    } });
    await runner.run({ workspaceId: "default", dagId: dag.dag_id });
    assert.equal(checked, true);
    assert.equal(calls > 0, mode.startsWith("confirmed"), JSON.stringify(diagnostic));
  });
}

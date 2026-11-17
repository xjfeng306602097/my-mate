import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { AgentDagRunner, documentArtifactContractIssues, durableArtifactSatisfiesInterruptedCompletion } from "../src/agent-dag-runner.js";
import { addAgentDagTask, createAgentDag, listAgentResults } from "../src/agent-orchestration-store.js";
import { createAgentBindingSnapshot, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { createConversationAction, completeConversationAction } from "../src/conversation-action-store.js";
import { applyConversationWorkspaceOperations, ensureConversationCodingTransaction } from "../src/conversation-coding-workspace.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSession, getSession } from "../src/session-store.js";
import { createSessionMessage } from "../src/session-message-store.js";
import { registerWorkspaceBinding } from "../src/workspace-binding-store.js";
import { resetTestRoot } from "./helpers.js";

test("DOCX completion requires a persisted Artifact Worker validation receipt", () => {
  const task = {
    context: { allowed_skills: ["artifact-document"] },
    binding_snapshot: { skill_policy: { locked_skills: [] } },
    expected_output: {},
    title: "Generate report document",
    objective: "Produce the final report document.",
    acceptance_criteria: [],
    verification_steps: [],
  } as never;
  const base = {
    artifact_id: "attachment-report",
    kind: "generated_output",
    name: "report.docx",
    uri: "/api/sessions/session/artifacts/attachment-report/download",
    mime_type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    sha256: "digest",
    size_bytes: 42,
    producer_agent_run_id: "run",
    metadata: {},
  };
  assert.match(documentArtifactContractIssues(task, [base])[0]!, /validation evidence/u);
  assert.deepEqual(documentArtifactContractIssues(task, [{
    ...base,
    metadata: { artifact_worker_action_id: "action", artifact_worker_validation: { valid: true } },
  }]), []);
});

test("a generic report document requirement accepts a validated PDF without forcing DOCX", () => {
  const task = {
    context: {},
    binding_snapshot: { skill_policy: { locked_skills: [] } },
    expected_output: {},
    title: "Generate research report",
    objective: "Generate a downloadable research report document.",
    acceptance_criteria: ["A downloadable report is produced."],
    verification_steps: [],
  } as never;
  assert.deepEqual(documentArtifactContractIssues(task, [{
    artifact_id: "attachment-report-pdf",
    kind: "generated_output",
    name: "report.pdf",
    uri: "/api/sessions/session/artifacts/attachment-report-pdf/download",
    mime_type: "application/pdf",
    sha256: "digest",
    size_bytes: 42,
    producer_agent_run_id: "run",
    metadata: {},
  }]), []);
});

test("DOCX or PDF is treated as an alternative output contract", () => {
  const task = {
    context: {},
    binding_snapshot: { skill_policy: { locked_skills: [] } },
    expected_output: {},
    title: "Generate research report",
    objective: "Produce a downloadable report document (DOCX 或 PDF).",
    acceptance_criteria: ["已产出可下载的调研报告文档"],
    verification_steps: [],
  } as never;
  assert.deepEqual(documentArtifactContractIssues(task, [{
    artifact_id: "attachment-report-pdf",
    kind: "generated_output",
    name: "report.pdf",
    uri: "/api/sessions/session/artifacts/attachment-report-pdf/download",
    mime_type: "application/pdf",
    sha256: "digest",
    size_bytes: 42,
    producer_agent_run_id: "run",
    metadata: {},
  }]), []);
});

test("forbidden DOCX side files do not block an explicitly requested PDF", () => {
  const task = { context: {}, binding_snapshot: { skill_policy: { locked_skills: [] } },
    title: "Generate the single PDF", expected_output: { expected_artifacts: ["report.pdf"] },
    objective: "生成单页 report.pdf。不创建除 report.pdf 以外的任何文件（不创建 md、docx、pptx、xlsx、图片或中间产物）。",
    acceptance_criteria: ["Do not create DOCX side files."], verification_steps: [],
  } as never;
  assert.deepEqual(documentArtifactContractIssues(task, []), []);
  assert.deepEqual(documentArtifactContractIssues({ ...task as object,
    objective: "Create report.pdf. No DOCX files.", acceptance_criteria: [],
  } as never, []), []);
  assert.match(documentArtifactContractIssues({ ...task as object,
    expected_output: { expected_artifacts: ["report.docx"] }, objective: "Create report.docx, do not create other files.",
  } as never, [])[0]!, /real validated DOCX/u);
  for (const objective of ["不要创建 PDF，生成 Word文档。", "Do not create PDF, create a Word document.", "生成 DOCX，不要创建其他文件。"]) {
    assert.match(documentArtifactContractIssues({ ...task as object, expected_output: {}, objective,
      acceptance_criteria: [],
    } as never, [])[0]!, /real validated DOCX/u, objective);
  }
});

test("a durable downloadable artifact closes a zero-round Provider interruption", () => {
  const completionContract: {
    status: "incomplete" | "blocked";
    reason: string;
    successful_action_ids: string[];
    failed_action_ids: string[];
  } = {
    status: "incomplete",
    reason: "Provider interrupted after 0 completed tool rounds; resume from persisted action evidence.",
    successful_action_ids: [],
    failed_action_ids: [],
  };
  const artifact = {
    artifact_id: "attachment-report-pdf",
    kind: "generated_output",
    name: "report.pdf",
    uri: "/api/sessions/session/artifacts/attachment-report-pdf/download",
    mime_type: "application/pdf",
    sha256: "digest",
    size_bytes: 42,
    producer_agent_run_id: "run",
    metadata: {},
  };
  assert.equal(durableArtifactSatisfiesInterruptedCompletion({ completionContract, missingArtifacts: [], artifacts: [artifact] }), true);
  assert.equal(durableArtifactSatisfiesInterruptedCompletion({ completionContract, missingArtifacts: ["report.pdf"], artifacts: [artifact] }), false);
  assert.equal(durableArtifactSatisfiesInterruptedCompletion({ completionContract: { ...completionContract, status: "blocked" }, missingArtifacts: [], artifacts: [artifact] }), false);
});

for (const scenario of ["operation-deleted", "command-deleted", "command-retained", "chinese-pair", "workspace-alternative"] as const) {
  test(`Workspace output evidence requires an existing file: ${scenario}`, async () => {
    resetTestRoot();
    const connection = upsertProviderConnection({
      connection_id: "file-evidence-provider", name: "Fixture", agent_runtime: "glm", provider: "glm",
      protocol: "openai-compatible", base_url: "https://provider.example", models: ["fixture"],
      default_model: "fixture", api_key: "fixture-key", credential_source: "managed",
      credential_env: "GLM_API_KEY", status: "active", metadata: {},
    });
    recordProviderConnectionVerification(connection.connection_id, {
      status: "verified", tested_at: new Date().toISOString(), detail: "fixture", duration_ms: 1, model: "fixture",
    });
    for (const [id, role, tools] of [
      ["file-evidence-main", "orchestrator", []],
      ["file-evidence-writer", "worker", ["workspace_apply_operations", "workspace_run_command", "web_search", "web_fetch"]],
    ] as const) {
      upsertAgentDefinition({ agentId: id, name: id, createdBy: "test", version: {
        role, model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "fixture", allow_runtime_override: false },
        tool_policy: { allowed_tools: [...tools], denied_tools: [], max_tool_rounds: 4 },
        workspace_policy: { read: true, write: true, allowed_project_ids: [] },
      } });
    }
    const main = createAgentBindingSnapshot({ agentId: "file-evidence-main" });
    const writer = createAgentBindingSnapshot({ agentId: "file-evidence-writer" });
    const session = createSession({ title: "File evidence", provider_connection_id: connection.connection_id, model: "fixture" });
    const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "file-evidence",
      title: "File evidence", objective: "Deliver the report", orchestratorBinding: main, createdBy: "test" });
    const { task, node } = addAgentDagTask({ dag, name: "Writer", objective: scenario === "chinese-pair"
      ? "实际创建docs/architecture.md和docs/api-contract.md。" : scenario === "workspace-alternative"
        ? "使用 text_file_create 或 workspace_apply_operations 在当前 Workspace 的 report.md 实际创建该文档。"
        : "Write report.md into the workspace.",
      binding: writer, context: { max_completion_attempts: 1 }, idempotencyKey: "file-evidence-writer" });
    const consumer = scenario === "chinese-pair" ? addAgentDagTask({ dag, name: "Backend", objective: "Use both completed architecture documents.",
      binding: writer, dependsOn: [node.node_id], idempotencyKey: "file-evidence-consumer" }) : null;
    const root = path.join(process.env.MY_MATE_DATA_DIR!, "workspace");
    fs.mkdirSync(root, { recursive: true });
    registerWorkspaceBinding({ workspaceId: "default", sessionId: session.session_id, desktopInstanceId: "desktop-test",
      capabilityId: "capability-test", rootPath: root, access: "sandbox-write", scope: "session" });
    let outputPath = "";
    let writerCalls = 0;
    let consumerCalls = 0;
    const runner = new AgentDagRunner({ turnHandler: async (input) => {
      const child = getSession(input.sessionId)!;
      const transaction = ensureConversationCodingTransaction(child);
      if (child.metadata.agent_task_id === consumer?.task.task_id) {
        consumerCalls += 1;
        for (const document of ["architecture", "api-contract"]) {
          assert.equal(fs.readFileSync(path.join(transaction.sandbox_root, "docs", `${document}.md`), "utf8"), `# ${document}\n`);
        }
        return { session: child, assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator",
          kind: "text", content: { text: "Both design documents were used for the backend handoff." } }) };
      }
      writerCalls += 1;
      outputPath = path.join(transaction.sandbox_root, "report.md");
      if (scenario === "chinese-pair") {
        outputPath = path.join(transaction.sandbox_root, "docs", "architecture.md");
        applyConversationWorkspaceOperations({ session: child, idempotencyKey: "write-architecture-pair", operations: [
          { kind: "write", path: "docs/architecture.md", content: "# architecture\n" },
          { kind: "write", path: "docs/api-contract.md", content: "# api-contract\n" },
        ] });
      } else if (scenario === "workspace-alternative") {
        assert.equal(task.expected_output.required_download_extension, undefined);
        applyConversationWorkspaceOperations({ session: child, idempotencyKey: "write-local-design", operations: [
          { kind: "write", path: "report.md", content: "# Design\n\nUseful local design without public research.\n" },
        ] });
      } else if (scenario === "operation-deleted") {
        applyConversationWorkspaceOperations({ session: child, idempotencyKey: "write-delete", operations: [
          { kind: "write", path: "report.md", content: "# Report\n" },
          { kind: "delete", path: "report.md" },
        ] });
      } else {
        // Model the durable receipt emitted by a successful command, whose
        // changed_paths includes removals as well as newly written files.
        fs.writeFileSync(outputPath, "# Report\n");
        if (scenario === "command-deleted") fs.unlinkSync(outputPath);
        const action = createConversationAction({ workspaceId: "default", sessionId: child.session_id,
          toolCallId: "command-output", toolName: "workspace_run_command", arguments: { command: "node", args: ["report.js"] }, riskLevel: "T2" });
        completeConversationAction({ action, result: { ok: true, changed_paths: ["report.md"] } });
      }
      return {
        session: child,
        assistantMessage: createSessionMessage({ session_id: child.session_id, role: "orchestrator", kind: "text", content: { text: '{"result":"done"}' } }),
        providerEvidence: { response_source: "provider", provider: "glm", model: "fixture",
          usage: { input_tokens: 10, output_tokens: 5 },
          completion_contract: { status: "satisfied", reason: "Terminal response", successful_action_ids: [], failed_action_ids: [] },
        } as never,
      };
    } });
    const outcome = await runner.run({ workspaceId: "default", dagId: dag.dag_id });
    const result = listAgentResults(task.task_id).at(-1)!;
    const retained = scenario === "command-retained" || scenario === "chinese-pair" || scenario === "workspace-alternative";
    assert.equal(fs.existsSync(outputPath), retained);
    assert.equal(outcome.status, retained ? "completed" : "waiting_human");
    assert.deepEqual(result.artifact_refs.map((artifact) => artifact.name).sort(), scenario === "chinese-pair"
      ? ["docs/api-contract.md", "docs/architecture.md"] : retained ? ["report.md"] : []);
    const completion = result.verification.evidence.completion_contract as { satisfied: boolean; missing_artifacts: string[] };
    assert.equal(completion.satisfied, retained);
    assert.deepEqual(completion.missing_artifacts, retained ? [] : ["report.md"]);
    if (consumer) {
      assert.equal(writerCalls, 1);
      assert.equal(consumerCalls, 1);
    }
  });
}

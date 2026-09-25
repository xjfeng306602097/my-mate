import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { AgentDagRunner } from "../src/agent-dag-runner.js";
import { addAgentDagTask, createAgentDag, listAgentResults } from "../src/agent-orchestration-store.js";
import { createAgentBindingSnapshot, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { createConversationAction, completeConversationAction } from "../src/conversation-action-store.js";
import { applyConversationWorkspaceOperations, ensureConversationCodingTransaction } from "../src/conversation-coding-workspace.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSession, getSession } from "../src/session-store.js";
import { createSessionMessage } from "../src/session-message-store.js";
import { registerWorkspaceBinding } from "../src/workspace-binding-store.js";
import { resetTestRoot } from "./helpers.js";

for (const scenario of ["operation-deleted", "command-deleted", "command-retained"] as const) {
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
      ["file-evidence-writer", "worker", ["workspace_apply_operations", "workspace_run_command"]],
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
    const { task } = addAgentDagTask({ dag, name: "Writer", objective: "Write report.md into the workspace.",
      binding: writer, context: { max_completion_attempts: 1 }, idempotencyKey: "file-evidence-writer" });
    const root = path.join(process.env.MY_MATE_DATA_DIR!, "workspace");
    fs.mkdirSync(root, { recursive: true });
    registerWorkspaceBinding({ workspaceId: "default", sessionId: session.session_id, desktopInstanceId: "desktop-test",
      capabilityId: "capability-test", rootPath: root, access: "sandbox-write", scope: "session" });
    let outputPath = "";
    const runner = new AgentDagRunner({ turnHandler: async (input) => {
      const child = getSession(input.sessionId)!;
      const transaction = ensureConversationCodingTransaction(child);
      outputPath = path.join(transaction.sandbox_root, "report.md");
      if (scenario === "operation-deleted") {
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
    const retained = scenario === "command-retained";
    assert.equal(fs.existsSync(outputPath), retained);
    assert.equal(outcome.status, retained ? "completed" : "waiting_human");
    assert.deepEqual(result.artifact_refs.map((artifact) => artifact.name), retained ? ["report.md"] : []);
    const completion = result.verification.evidence.completion_contract as { satisfied: boolean; missing_artifacts: string[] };
    assert.equal(completion.satisfied, retained);
    assert.deepEqual(completion.missing_artifacts, retained ? [] : ["report.md"]);
  });
}

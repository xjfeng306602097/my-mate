import { addAgentDagTask, createAgentDag, getAgentTask, saveAgentDag, saveAgentTask } from "../../src/agent-orchestration-store.js";
import { createAgentBindingSnapshot, upsertAgentDefinition } from "../../src/agent-runtime-store.js";
import { createDagProposal } from "../../src/dag-proposal-store.js";
import { dagDefinitionFromWorkflowTemplate } from "../../src/orchestration-protocol.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../../src/provider-connection-store.js";
import { createSession } from "../../src/session-store.js";
import { buildPublishedTemplate, resetTestRoot } from "../helpers.js";

/** A completed DAG with a proposal that is still only a draft. */
export function seedCompletedDag(options: { workerRouting?: "pinned" | "preferred" } = {}) {
  resetTestRoot();
  const connection = upsertProviderConnection({ connection_id: "promotion-provider", name: "Test Provider", agent_runtime: "glm", provider: "glm",
    protocol: "openai-compatible", base_url: "https://provider.example", models: ["promotion-model"], default_model: "promotion-model",
    api_key: "fixture-only-secret", credential_source: "managed", credential_env: "GLM_API_KEY", status: "active", metadata: {} });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "fixture", duration_ms: 1, model: "promotion-model" });
  // A second verified connection, so a step can be moved to a different model.
  const alternate = upsertProviderConnection({ connection_id: "promotion-provider-b", name: "Alternate Provider", agent_runtime: "glm", provider: "glm",
    protocol: "openai-compatible", base_url: "https://provider-b.example", models: ["promotion-model-b"], default_model: "promotion-model-b",
    api_key: "fixture-only-secret-b", credential_source: "managed", credential_env: "GLM_API_KEY", status: "active", metadata: {} });
  recordProviderConnectionVerification(alternate.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "fixture", duration_ms: 1, model: "promotion-model-b" });
  const policyFor = (role: "orchestrator" | "worker") => ({ role,
    // A pinned Agent keeps its model; a preferred one may be routed to another model per step.
    model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "promotion-model", allow_runtime_override: role === "worker" && options.workerRouting === "preferred" },
    // The worker declares the capabilities its steps were named for, as an Agent that really ran them would.
    ...(role === "worker" ? { capability_policy: { capability_tags: ["research", "write", "specialist"], allow_delegation: false, input_contract: {}, output_contract: {}, acceptance_criteria: [], verification_steps: [] } } : {}),
    tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 4 },
    workspace_policy: { read: true, write: false, allowed_project_ids: [] } });
  upsertAgentDefinition({ agentId: "promotion-main", name: "Main", createdBy: "test", version: policyFor("orchestrator") });
  upsertAgentDefinition({ agentId: "promotion-worker", name: "Worker", createdBy: "test", version: policyFor("worker") });
  const mainBinding = createAgentBindingSnapshot({ agentId: "promotion-main" });
  const workerBinding = createAgentBindingSnapshot({ agentId: "promotion-worker" });

  const session = createSession({ title: "Promotion", created_by: "test", provider_connection_id: connection.connection_id, model: "promotion-model",
    agent_id: mainBinding.agent_id, agent_version: mainBinding.agent_version, agent_binding_mode: "pinned", defer_conversation_reply: true });
  const agentNode = buildPublishedTemplate().nodes[0];
  const sourceTemplate = buildPublishedTemplate({
    nodes: [
      { ...agentNode, id: "research", name: "Research", agent_id: "promotion-worker", allowed_skills: [], config: { allowed_tools: [], output_contract: { expected_artifacts: ["notes"] } } },
      { ...agentNode, id: "write", name: "Write", agent_id: "promotion-worker", allowed_skills: [], config: { allowed_tools: [], output_contract: { expected_artifacts: ["report"] } } },
    ],
    edges: [{ from: "research", to: "write", condition: null, label: null }],
  });
  const definition = dagDefinitionFromWorkflowTemplate({ template: sourceTemplate as never, objective: "Summarize ACME Corp Q3" });

  const dag = createAgentDag({ workspaceId: "default", sessionId: session.session_id, idempotencyKey: "promote:1", title: "ACME summary",
    objective: definition.objective, orchestratorBinding: mainBinding, createdBy: session.created_by, policy: { require_reviewer: false } });
  const research = addAgentDagTask({ dag, name: "Research", objective: "Collect", binding: workerBinding, idempotencyKey: "r" });
  const write = addAgentDagTask({ dag, name: "Write", objective: "Write", binding: workerBinding, dependsOn: [research.node.node_id], idempotencyKey: "w" });
  research.node.definition_node_id = "research";
  write.node.definition_node_id = "write";
  const persist = () => {
    for (const node of dag.nodes) {
      const task = getAgentTask(dag.workspace_id, node.task_id)!;
      task.status = node.status;
      saveAgentTask(task);
    }
    dag.state_revision = saveAgentDag(dag).state_revision;
  };
  persist();
  for (const [dagStatus, nodeStatus] of [["ready", "accepted"], ["running", "running"], ["completed", "completed"]] as const) {
    dag.status = dagStatus;
    dag.nodes.forEach((node) => { node.status = nodeStatus; });
    persist();
  }

  const proposal = createDagProposal({ missionId: session.session_id, sessionId: session.session_id, orchestratorAgentId: "promotion-main",
    sourceMessageId: null, sourceRevision: null, sourceOption: null, title: dag.title, summary: dag.objective, missionSpecContract: null,
    plannerContext: { provider_id: null, model: null, orchestrator_agent_id: "promotion-main", system_prompt_summary: null, fallback_used: false, fallback_reason: null },
    dagDraft: {}, routeCompare: null, dagDefinition: definition });

  return { dag, proposal, workerBinding, mainBinding };
}

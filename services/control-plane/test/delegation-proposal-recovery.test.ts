import assert from "node:assert/strict";
import test from "node:test";
import { completeConversationAction, conversationActionArgumentsDigest, createConversationAction, listConversationActions } from "../src/conversation-action-store.js";
import { completionContractForReply, completionContractToolResults, generateProviderConversationReply, streamProviderConversationReply, unresolvedCarriedDelegationFailureActionIds } from "../src/conversation-provider.js";
import { listAgentDags } from "../src/agent-orchestration-store.js";
import { upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { createDagProposal, getDagProposal, updateDagProposal } from "../src/dag-proposal-store.js";
import { listConversationEventPage } from "../src/conversation-event-store.js";
import { normalizeDagDefinition } from "../src/orchestration-protocol.js";
import { routeConversationIntent } from "../src/conversation-intent-router.js";
import { refineConversationIntent } from "../src/conversation-intent-intelligence.js";
import { updateMemorySettings } from "../src/memory-settings-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSessionMessage, listSessionMessages } from "../src/session-message-store.js";
import { createSession } from "../src/session-store.js";
import { normalizePersistedCompletionContract } from "../src/conversation-completion-contract.js";
import { hasSuccessfulProposalValidationRetry } from "../src/conversation-proposal-recovery.js";
import type { DagDefinition, DagDefinitionNode } from "../src/types.js";
import { resetTestRoot, seedAgentProfile } from "./helpers.js";

function batchArguments() {
  return {
    name: "四城市90后婚育情况统计调研", objective: "Research four cities and synthesize a report", idempotency_key: "four-city-batch",
    tasks: ["广州", "深圳", "上海", "北京"].map((city) => ({ name: `调研${city}90后婚育统计`, objective: `Research marriage and fertility statistics for ${city}`, agent_id: "researcher", agent_version: 1 })),
    synthesis: { name: "统筹汇总四城90后婚育统计", objective: "Compare all four cities and produce a sourced report", agent_id: "default-agent", agent_version: 2 },
  };
}

test("a durable proposal publishes its review-ready state before the conversation finishes", () => {
  resetTestRoot();
  const session = createSession({ title: "Independent review of upstream evidence" });
  const proposal = createDagProposal({
    sessionId: session.session_id, missionId: session.session_id, orchestratorAgentId: null,
    sourceMessageId: null, sourceRevision: null, sourceOption: null, title: "Review", summary: "Review",
    missionSpecContract: null,
    plannerContext: { provider_id: null, model: null, orchestrator_agent_id: null, system_prompt_summary: null, fallback_used: false, fallback_reason: null },
    dagDraft: {}, routeCompare: null, status: "draft",
  });
  const events = () => listConversationEventPage({ workspaceId: session.workspace_id || "default", sessionId: session.session_id,
    afterSequence: 0, limit: 10 }).events.filter(event => event.payload.proposal_id === proposal.proposal_id);
  assert.equal(events().length, 0);
  updateDagProposal(session.session_id, proposal.proposal_id, current => ({ ...current, status: "review_ready" }));
  assert.equal(getDagProposal(session.session_id, proposal.proposal_id)?.status, "review_ready");
  updateDagProposal(session.session_id, proposal.proposal_id, current => ({ ...current, summary: "Revised summary" }));
  assert.equal(events().length, 1);
  assert.equal(events()[0]!.type, "conversation.workspace_updated");
  assert.equal(events()[0]!.payload.proposal_status, "review_ready");
});

test("model-qualified multiple Agent assignments replace an older goal and cannot be downgraded by intent refinement", async () => {
  resetTestRoot();
  const session = createSession({ initial_message: "hi" });
  const request = "需要你做个调研，你安排多个deepseek flash的agent,帮我分别调研广州、深圳、上海、北京关于90后的婚育情况统计";
  const routed = routeConversationIntent(request);
  assert.equal(routed.intent, "capture_goal");
  assert.equal(routed.directive_text, request);
  updateMemorySettings({ intelligence: { intent_model_enabled: true } });
  const refined = await refineConversationIntent(session, routed, { fetchImpl: async () => { assert.fail("Explicit fan-out must not be downgraded by an intent model"); } });
  assert.deepEqual(refined, routed);
});

function definitionForBatch(args = batchArguments()): DagDefinition {
  const node = (task: typeof args.synthesis, nodeId: string, dependsOn: string[]) => ({
    node_id: nodeId, name: task.name, kind: "agent_task", objective: task.objective,
    agent_selector: { agent_id: task.agent_id, agent_version: task.agent_version, role: "worker", capability_tags: [] },
    depends_on: dependsOn, join_policy: "all",
    join_quorum: null, condition: null, state_input: {}, state_output: [], human_gate: null,
    retry_policy: { max_attempts: 1, backoff_seconds: 0 }, allowed_tools: [], allowed_skills: [], input_contract: {}, output_contract: {},
    autonomy_mode: "assisted", max_tool_rounds: null, max_runtime_seconds: null, reviewer_node_id: null, metadata: {},
  } as DagDefinitionNode);
  const tasks = args.tasks.map((task, index) => node(task, `city-${index}`, []));
  return normalizeDagDefinition({
    schema_version: 1, definition_id: "four-city-proposal", title: args.name, objective: args.objective,
    nodes: [...tasks, node({ ...args.synthesis, name: "统筹汇总并生成报告" }, "report", tasks.map((task) => task.node_id))],
    edges: [], state_schema: {}, initial_state: {}, policy: {}, metadata: {},
  } as unknown as DagDefinition);
}

const variants = ["same-work", "reordered", "missing-proposal", "earlier-proposal", "other-session", "missing-city", "duplicate-city", "changed-objective", "changed-agent", "changed-version", "missing-synthesis", "partial-join", "any-join", "conditional-task", "not-reviewable", "setup-required", "superseded", "unpersisted", "runtime-failure", "already-dispatched"] as const;

for (const variant of ["same-work", "reordered", "different-key-same-work", "contract-repair", "changed-node-objective", "changed-objective", "changed-agent", "changed-model", "changed-provider", "changed-tools", "changed-permission", "changed-topology", "changed-artifact", "changed-input", "missing-city", "not-reviewable", "setup-required", "capability-gap", "superseded", "missing-proposal", "mismatched-proposal", "earlier-success", "other-session", "runtime-failure", "already-dispatched", "nonterminal", "mixed-failures"] as const) {
  test(`schema repair reconciles current and persisted completion without masking other work: ${variant}`, () => {
    resetTestRoot();
    const session = createSession({ title: "Proposal validation recovery" });
    const definition = definitionForBatch();
    const objective = "Research Guangzhou, Shenzhen, Shanghai and Beijing IT employment using four parallel Agents, then synthesize a sourced comparison report.";
    const args = { title: definition.title, objective, reason: "Create a research plan", idempotency_key: "schema-v1",
      nodes: definition.nodes.map(node => ({ node_id: node.node_id, name: node.name, objective: node.objective, kind: node.kind,
        agent_id: node.agent_selector!.agent_id, role: "worker", depends_on: node.depends_on,
        allowed_tools: ["web_search", "web_fetch"], autonomy_mode: "assisted",
        model_requirement: { mode: "exact", model: "deepseek-v4-pro", provider_connection_id: "deepseek", fallback: "forbid" },
        deliverable_labels: [node.name] })) };
    if (variant === "contract-repair") Object.assign(args.nodes[4]!, {
      input_contract: { required_from: args.nodes[4]!.depends_on },
      output_contract: { deliverable_labels: args.nodes[4]!.deliverable_labels,
        required_source_inclusions: args.nodes[4]!.depends_on.map(node_id => ({ node_id, field: "summary" })) },
    });
    const failure = completeConversationAction({ action: createConversationAction({ workspaceId: "default", sessionId: session.session_id,
      toolCallId: "invalid-schema", toolName: "dag_propose", arguments: args, riskLevel: "T1" }),
      result: { ok: false, ...(variant === "already-dispatched" ? { dag_id: "running-dag" } : {}) },
      errorCode: variant === "runtime-failure" ? "tool_execution_failed" : "invalid_arguments" });
    const corrected = structuredClone(args) as Record<string, unknown>;
    corrected.idempotency_key = variant === "different-key-same-work" ? args.idempotency_key : "schema-v3";
    corrected.reason = "Correct the rejected plan before user confirmation";
    for (const node of corrected.nodes as Record<string, unknown>[]) {
      node.output_contract = { deliverable_labels: node.deliverable_labels };
      delete node.deliverable_labels;
    }
    const nodes = corrected.nodes as Record<string, unknown>[];
    if (variant === "reordered") nodes.reverse();
    if (variant === "changed-node-objective") nodes[0]!.objective = "Write a cooking recipe";
    if (variant === "changed-objective") corrected.objective = "An unrelated cooking task";
    if (variant === "changed-agent") nodes[0]!.agent_id = "another-worker";
    if (variant === "changed-model") (nodes[0]!.model_requirement as Record<string, unknown>).model = "deepseek-flash";
    if (variant === "changed-provider") (nodes[0]!.model_requirement as Record<string, unknown>).provider_connection_id = "other-provider";
    if (variant === "changed-tools") nodes[0]!.allowed_tools = ["workspace_write_text"];
    if (variant === "changed-permission") nodes[0]!.autonomy_mode = "autopilot";
    if (variant === "changed-topology") nodes[4]!.depends_on = ["city-0"];
    if (variant === "contract-repair") delete nodes[4]!.input_contract;
    if (variant === "changed-artifact") (nodes[4]!.output_contract as Record<string, unknown>).expected_artifacts = ["unrelated.pdf"];
    if (variant === "changed-input") nodes[0]!.input_contract = { context_inheritance: { mode: "selected_snapshot", sources: [{ node_id: "outside", field: "summary" }] } };
    if (variant === "missing-city") nodes.splice(0, 1);
    if (variant === "mismatched-proposal") definition.nodes[0]!.objective = "A different persisted task";
    const proposal = createDagProposal({ sessionId: session.session_id, missionId: session.session_id, orchestratorAgentId: "default-agent",
      sourceMessageId: null, sourceRevision: null, sourceOption: null, title: definition.title, summary: objective,
      status: variant === "superseded" ? "superseded" : "review_ready", missionSpecContract: null,
      plannerContext: { provider_id: null, model: null, orchestrator_agent_id: "default-agent", system_prompt_summary: null, fallback_used: false, fallback_reason: null },
      dagDraft: {}, routeCompare: null, dagDefinition: definition });
    const success = completeConversationAction({ action: { ...createConversationAction({ workspaceId: "default",
      sessionId: variant === "other-session" ? createSession({ title: "Other task" }).session_id : session.session_id,
      toolCallId: "corrected-schema", toolName: "dag_propose", arguments: corrected, riskLevel: "T1" }),
      ...(variant === "earlier-success" ? { created_at: "2020-01-01T00:00:00.000Z" } : {}) },
      result: { ok: true, reviewable: variant !== "not-reviewable", proposal: { proposal_id: variant === "missing-proposal" ? "invented" : proposal.proposal_id,
        provider_setup_required: variant === "setup-required", capability_gap_required: variant === "capability-gap" } } });
    const repaired = ["same-work", "reordered", "different-key-same-work", "contract-repair", "nonterminal", "mixed-failures"].includes(variant);
    assert.equal(hasSuccessfulProposalValidationRetry(failure, [success]), repaired);
    const results = [failure, success].map(action => ({ tool_call_id: action.tool_call_id, tool_name: action.tool_name,
      action_id: action.action_id, is_error: action.status === "failed", content: { ...action.result, code: action.error_code } }));
    const contract = completionContractForReply({ session, text: "The corrected plan is ready for review. No Agent has started.", finishReason: "stop",
      continuationLimitReached: false, toolRoundLimitReached: false, toolResults: completionContractToolResults(session, results, []) });
    assert.equal(contract.status, repaired ? "satisfied" : "incomplete");
    const persisted = { status: "incomplete", reason: "The Provider returned 1 unresolved tool action failure(s); the task is not complete until they are resolved.",
      successful_action_ids: [success.action_id], failed_action_ids: [failure.action_id, ...(variant === "mixed-failures" ? ["unrepaired-failure"] : [])] };
    const projection = normalizePersistedCompletionContract(persisted, variant === "nonterminal" ? "length" : "stop", session.session_id);
    assert.equal(projection.status, repaired && !["nonterminal", "mixed-failures"].includes(variant) ? "satisfied" : "incomplete");
    assert.equal(persisted.status, "incomplete");
    assert.equal(listConversationActions(session.session_id).find(action => action.action_id === failure.action_id)!.status, "failed");
    assert.equal(listAgentDags("default", session.session_id).length, 0);
  });
}

for (const variant of ["added-routing-node", "missing-original-node", "changed-route", "new-user-request", "wrong-digest", "rework-repair", "role-repair", "cycle-repair", "runtime-failure", "permission-denied", "already-dispatched", "setup-required", "capability-gap", "nonterminal"] as const) {
  test(`a validated same-turn planning repair can add routing without hiding missing work: ${variant}`, () => {
    resetTestRoot();
    const connection = upsertProviderConnection({ connection_id: "deepseek", name: "Planning fixture", agent_runtime: "codex", provider: "test",
      protocol: "openai-compatible", base_url: "https://fixture.example", models: ["deepseek-flash"], default_model: "deepseek-flash",
      api_key: "fixture-only", credential_source: "managed", status: "active", metadata: {} });
    recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), model: "deepseek-flash",
      detail: "deterministic test fixture", duration_ms: 0 });
    for (const agentId of ["researcher", "default-agent", "default-agent"]) upsertAgentDefinition({ agentId, name: agentId, createdBy: "test", version: {
      role: "worker", model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "deepseek-flash", allow_runtime_override: false },
      tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 2 }, workspace_policy: { read: false, write: false, allowed_project_ids: [] },
    } });
    const session = createSession({ title: "Planning repair with added routing" });
    const definition = definitionForBatch();
    const timestamp = Date.now() - 1000;
    const source = createSessionMessage({ session_id: session.session_id, role: "user", kind: "text",
      content: { text: definition.objective }, created_at: new Date(timestamp).toISOString() });
    const args = { title: definition.title, objective: definition.objective, idempotency_key: "invalid-plan",
      nodes: definition.nodes.map(node => ({ node_id: node.node_id, name: node.name, kind: node.kind, objective: node.objective,
        agent_id: node.agent_selector!.agent_id, depends_on: node.depends_on,
        model_requirement: { mode: "exact", model: "deepseek-flash", provider_connection_id: "deepseek", fallback: "forbid" } })) };
    const failure = completeConversationAction({ action: { ...createConversationAction({ workspaceId: "default", sessionId: session.session_id,
      toolCallId: "invalid-plan", toolName: "dag_propose", arguments: args, riskLevel: "T1" }), created_at: new Date(timestamp + 1).toISOString() },
      result: { ok: false, ...(variant === "already-dispatched" ? { dag_id: "running-dag" } : {}) },
      errorCode: variant === "rework-repair" ? "dag_definition_rework_invalid" : variant === "role-repair" ? "proposal_agent_role_mismatch"
        : variant === "cycle-repair" ? "dag_definition_cycle" : variant === "runtime-failure" ? "tool_execution_failed"
          : variant === "permission-denied" ? "tool_not_allowed" : "invalid_arguments" });
    const corrected = { ...structuredClone(args), idempotency_key: "corrected-plan" };
    const dispatch = { ...structuredClone(definition.nodes.at(-1)!), node_id: "dispatch", name: "Routing dispatch", depends_on: ["report"] };
    definition.nodes.push(dispatch);
    corrected.nodes.push({ ...structuredClone(corrected.nodes.at(-1)!), node_id: "dispatch", name: "Routing dispatch", depends_on: ["report"] });
    if (variant === "missing-original-node") corrected.nodes.splice(0, 1);
    if (variant === "changed-route") corrected.nodes[0]!.model_requirement.model = "deepseek-v4-pro";
    const newSource = variant === "new-user-request" ? createSessionMessage({ session_id: session.session_id, role: "user", kind: "text",
      content: { text: "Start a different plan" }, created_at: new Date(timestamp + 1500).toISOString() }) : source;
    const proposal = createDagProposal({ sessionId: session.session_id, missionId: session.session_id, orchestratorAgentId: "default-agent",
      sourceMessageId: newSource.message_id, sourceRevision: null, sourceOption: null, title: definition.title, summary: definition.objective,
      status: "review_ready", missionSpecContract: null, plannerContext: { provider_id: null, model: null, orchestrator_agent_id: "default-agent",
        system_prompt_summary: null, fallback_used: false, fallback_reason: null }, dagDraft: {}, routeCompare: null,
      dagDefinition: definition, createdAt: new Date(timestamp + 2000).toISOString(),
      metadata: { arguments_digest: variant === "wrong-digest" ? "wrong" : conversationActionArgumentsDigest(corrected) } });
    if (variant === "capability-gap") updateDagProposal(session.session_id, proposal.proposal_id,
      current => ({ ...current, metadata: { ...current.metadata, capability_gaps: [{ kind: "tool", blocking: true }] } }));
    const success = completeConversationAction({ action: { ...createConversationAction({ workspaceId: "default", sessionId: session.session_id,
      toolCallId: "corrected-plan", toolName: "dag_propose", arguments: corrected, riskLevel: "T1" }), created_at: new Date(timestamp + 2000).toISOString() },
      result: { ok: true, created: true, reviewable: true, proposal: { proposal_id: proposal.proposal_id,
        ...(variant === "setup-required" ? { provider_setup_required: true } : {}) } } });
    const expected = ["added-routing-node", "rework-repair", "role-repair", "cycle-repair", "nonterminal"].includes(variant);
    assert.equal(hasSuccessfulProposalValidationRetry(failure, [success]), expected, JSON.stringify({
      proposal: { status: proposal.status, source: proposal.source_message_id, created: proposal.created_at, metadata: proposal.metadata },
      failure: { created: failure.created_at, completed: failure.completed_at }, success: { created: success.created_at },
    }));
    const persisted = normalizePersistedCompletionContract({ status: "incomplete",
      reason: "The Provider returned 1 unresolved tool action failure(s); the task is not complete until they are resolved.",
      successful_action_ids: [success.action_id], failed_action_ids: [failure.action_id] }, variant === "nonterminal" ? "length" : "stop", session.session_id);
    assert.equal(persisted.status, expected && variant !== "nonterminal" ? "satisfied" : "incomplete");
    assert.equal(listConversationActions(session.session_id).find(action => action.action_id === failure.action_id)!.status, "failed");
    assert.equal(listAgentDags("default", session.session_id).length, 0);
  });
}

for (const variant of variants) {
  test(`a durable routing rejection is recovered only by the same reviewable proposal: ${variant}`, () => {
    resetTestRoot();
    const session = createSession({ title: "Four-city research" });
    createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "Research four cities using multiple Agents" } });
    const args = batchArguments();
    const failure = completeConversationAction({
      action: createConversationAction({ workspaceId: "default", sessionId: session.session_id, toolCallId: "batch", toolName: "delegate_batch", arguments: args, riskLevel: "T1" }),
      result: { ok: false, ...(variant === "already-dispatched" ? { dag_id: "running-dag" } : {}) },
      errorCode: variant === "runtime-failure" ? "delegation_failed" : "durable_dag_proposal_required",
    });
    createSessionMessage({ session_id: session.session_id, role: "orchestrator", kind: "text", content: { completion_contract: { failed_action_ids: [failure.action_id] } } });
    const definition = definitionForBatch(args);
    if (variant === "reordered") definition.nodes.reverse();
    if (variant === "missing-city") definition.nodes.splice(0, 1);
    if (variant === "duplicate-city") definition.nodes[1] = { ...definition.nodes[0]!, node_id: "city-1" };
    if (variant === "changed-objective") definition.nodes[0]!.objective = "Write an unrelated cooking recipe";
    if (variant === "changed-agent") definition.nodes[0]!.agent_selector!.agent_id = "other-researcher";
    if (variant === "changed-version") definition.nodes[0]!.agent_selector!.agent_version = 3;
    if (variant === "missing-synthesis") definition.nodes.pop();
    if (variant === "partial-join") definition.nodes[4]!.depends_on.pop();
    if (variant === "any-join") definition.nodes[4]!.join_policy = "any";
    if (variant === "conditional-task") definition.nodes[0]!.condition = { path: "skip_city", operator: "equals", value: true };
    const proposal = createDagProposal({
      sessionId: variant === "other-session" ? createSession({ title: "Other task" }).session_id : session.session_id,
      missionId: session.session_id, orchestratorAgentId: "default-agent", sourceMessageId: null, sourceRevision: null, sourceOption: null,
      title: args.name, summary: args.objective, status: variant === "superseded" ? "superseded" : "review_ready",
      missionSpecContract: null, plannerContext: { provider_id: null, model: null, orchestrator_agent_id: "default-agent", system_prompt_summary: null, fallback_used: false, fallback_reason: null },
      dagDraft: {}, routeCompare: null, dagDefinition: definition,
      ...(variant === "earlier-proposal" ? { createdAt: "2020-01-01T00:00:00.000Z" } : {}),
    });
    const success = variant === "missing-proposal" ? null : completeConversationAction({
      action: createConversationAction({ workspaceId: "default", sessionId: session.session_id, toolCallId: "proposal", toolName: "dag_propose", arguments: { title: args.name }, riskLevel: "T1" }),
      result: { ok: true, reviewable: variant !== "not-reviewable", proposal: { proposal_id: variant === "unpersisted" ? "invented-proposal" : proposal.proposal_id, status: "review_ready", provider_setup_required: variant === "setup-required", confirmation_required: true } },
    });
    const results = [failure, ...(success ? [success] : [])].map((action) => ({
      tool_call_id: action.tool_call_id, tool_name: action.tool_name, action_id: action.action_id,
      is_error: action.status === "failed", content: { ...action.result, code: action.error_code },
    }));
    const resolved = variant === "same-work" || variant === "reordered";
    const expected = resolved ? [] : [failure.action_id];
    const carried = unresolvedCarriedDelegationFailureActionIds(session, listSessionMessages(session.session_id), []);
    assert.deepEqual(carried, expected);
    const contract = completionContractForReply({
      session, text: "The proposal is ready for review; no Agent has started yet.", finishReason: "stop",
      continuationLimitReached: false, toolRoundLimitReached: false,
      toolResults: completionContractToolResults(session, results, []),
    });
    assert.equal(contract.status, resolved ? "satisfied" : "incomplete");
    assert.deepEqual(contract.failed_action_ids, expected);
    if (variant !== "missing-proposal") {
      const resumed = completionContractForReply({ session, text: "The proposal awaits confirmation.", finishReason: "stop", continuationLimitReached: false, toolRoundLimitReached: false,
        priorUnresolvedDelegationFailureActionIds: carried, toolResults: completionContractToolResults(session, [], carried) });
      assert.equal(resumed.status, resolved ? "satisfied" : "incomplete");
    }
    assert.equal(failure.status, "failed");
    assert.equal(proposal.compiled_agent_dag_id, null);
  });
}

for (const stream of [false, true]) for (const recover of [false, true, "schema", "role", "rework", "labels"] as const) {
  test(`the Provider loop creates one review-ready graph without starting Agents (stream=${stream}, recover=${recover})`, async () => {
    resetTestRoot();
    const model = "proposal-recovery-model";
    const connection = upsertProviderConnection({ connection_id: "proposal-recovery", name: "Recovery fixture", agent_runtime: "codex", provider: "test", protocol: "openai-compatible",
      base_url: "https://fixture.example", models: [model], default_model: model, api_key: "fixture-only", credential_source: "managed", status: "active", metadata: {} });
    recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), model, detail: "test", duration_ms: 0 });
    seedAgentProfile({ profile_id: "default-agent", name: "Main", description: "Main", provider_connection_id: connection.connection_id, agent_runtime: "codex", default_skills: [],
      allowed_tools: ["delegate_batch", "dag_propose", "dag_status"], policy_tags: ["autopilot"], status: "active", metadata: {} });
    upsertAgentDefinition({ agentId: "researcher", name: "Researcher", createdBy: "test", version: {
      role: "worker", model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model, allow_runtime_override: false },
      tool_policy: { allowed_tools: [], denied_tools: [], max_tool_rounds: 2 }, workspace_policy: { read: false, write: false, allowed_project_ids: [] },
    } });
    const session = createSession({ initial_message: recover === "schema"
      ? "请创建可审批的持久化DAG，安排4个 Agent 同时分别调研广州、深圳、上海、北京，第5个Agent汇总全部结果。绝不执行 dag_run，等待审批。"
      : "安排4个Agent分别调研广州、深圳、上海、北京，然后统筹汇总生成报告。", provider_connection_id: connection.connection_id, model });
    createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: session.current_goal || "Research four cities using multiple Agents." } });
    const args = batchArguments();
    delete (args.synthesis as Partial<typeof args.synthesis>).agent_version;
    const definition = definitionForBatch(args);
    const proposalArgs = { title: args.name, objective: args.objective, idempotency_key: "recovered-proposal",
      nodes: definition.nodes.map((node) => ({ node_id: node.node_id, name: node.name, objective: node.objective, kind: node.kind,
        agent_id: node.agent_selector!.agent_id, agent_version: node.agent_selector!.agent_version, role: node.node_id === "report" ? "orchestrator" : "worker", depends_on: node.depends_on })) };
    let round = 0;
    const reply = await (stream ? streamProviderConversationReply : generateProviderConversationReply)({
      session, messages: listSessionMessages(session.session_id), memoryRecall: false, allowedToolNames: ["delegate_batch", "dag_propose", "dag_status"], onDelta: () => {},
      fetchImpl: async (_url, init) => {
        const payload = JSON.parse(String(init?.body));
        const system = payload.messages.filter((message: { role: string }) => message.role === "system").map((message: { content: string }) => message.content).join("\n");
        assert.match(system, /This Task requires one reviewable durable DAG/);
        assert.doesNotMatch(system, /use delegate_batch directly in this turn/);
        const callName = recover === "labels" ? round === 0 ? "dag_propose" : null
          : recover === "role" || recover === "rework" ? round < 2 ? "dag_propose" : null
          : recover === "schema" ? round < 3 ? "dag_propose" : null
          : recover && round === 0 ? "delegate_batch" : round === (recover ? 1 : 0) ? "dag_propose" : null;
        if (callName === "dag_propose" && recover === true) assert.match(JSON.stringify(payload.messages), /durable_dag_proposal_required/);
        const callArgs = structuredClone(callName === "delegate_batch" ? args : proposalArgs) as Record<string, unknown>;
        if (callName === "dag_propose" && recover === "labels") for (const node of callArgs.nodes as Record<string, unknown>[]) {
          node.deliverable_labels = [String(node.name)];
          node.output_contract = { deliverable_labels: [String(node.name), "Key findings"] };
        }
        if (callName === "dag_propose" && recover === "role" && round === 0) (callArgs.nodes as Record<string, unknown>[])[0]!.role = "reviewer";
        if (callName === "dag_propose" && recover === "rework" && round === 0) (callArgs.nodes as Record<string, unknown>[])[4]!.rework = {
          when: { path: "decision", operator: "equals", value: "revise" }, allowed_target_node_ids: ["city-0"],
          target_node_ids_path: "revision_node_ids", return_to_node_id: "city-0", max_rounds: 2,
        };
        if (recover === "schema" && callName) {
          callArgs.idempotency_key = `schema-repair-v${round + 1}`;
          for (const node of callArgs.nodes as Record<string, unknown>[]) {
            if (round === 0) node.deliverable_label = String(node.name);
            else node.output_contract = { deliverable_labels: [String(node.name)] };
            if (round === 1) delete node.kind;
          }
          if (round > 0) assert.match(JSON.stringify(payload.messages), /invalid_arguments/);
        }
        const message = callName ? { content: "", tool_calls: [{ index: 0, id: `call-${round}`, type: "function", function: { name: callName, arguments: JSON.stringify(callArgs) } }] }
          : { content: "The proposal is ready for review. No research has started; waiting for your approval. Once you approve, I will execute the plan." };
        round += 1;
        const body = { model, choices: [{ [stream ? "delta" : "message"]: message, finish_reason: callName ? "tool_calls" : "stop" }] };
        return stream ? new Response(`data: ${JSON.stringify(body)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } }) : Response.json(body);
      },
    });
    assert.equal(reply.evidence.completion_contract.status, "satisfied");
    assert.deepEqual(reply.evidence.completion_contract.failed_action_ids, []);
    assert.equal(listAgentDags("default", session.session_id).length, 0);
    const actions = listConversationActions(session.session_id);
    assert.equal(actions.filter((action) => action.tool_name === "dag_propose" && action.status === "succeeded").length, 1);
    if (recover === "labels") {
      const success = actions.find(action => action.tool_name === "dag_propose" && action.status === "succeeded")!;
      const proposal = getDagProposal(session.session_id, (success.result!.proposal as { proposal_id: string }).proposal_id)!;
      for (const node of proposal.dag_definition!.nodes) assert.deepEqual(node.output_contract.deliverable_labels, [node.name, "Key findings"]);
    }
    assert.equal(actions.filter((action) => action.tool_name === "delegate_batch" && action.status === "failed").length, recover === true ? 1 : 0);
    assert.equal(actions.filter((action) => action.tool_name === "dag_propose" && action.status === "failed").length,
      recover === "schema" ? 2 : recover === "role" || recover === "rework" ? 1 : 0);
    if (recover === "role" || recover === "rework") assert.equal(actions.find(action => action.tool_name === "dag_propose" && action.status === "failed")!.error_code,
      recover === "role" ? "proposal_agent_role_mismatch" : "dag_definition_rework_invalid");
    if (recover === "schema") {
      const failedProposal = actions.find(action => action.tool_name === "dag_propose" && action.status === "failed")!;
      assert.match(String(failedProposal.result?.message), /must NOT have additional properties \(deliverable_label\)/);
      assert.match(String(failedProposal.result?.message), /preserving node_id, name, kind, objective, depends_on/);
    }
    if (!recover) {
      const action = actions.find(candidate => candidate.tool_name === "dag_propose" && candidate.status === "succeeded")!;
      const resumeToolHistory = [{ role: "tool_results" as const, results: [{ tool_call_id: action.tool_call_id,
        tool_name: action.tool_name, action_id: action.action_id, is_error: false, content: action.result! }] }];
      const resume = () => (stream ? streamProviderConversationReply : generateProviderConversationReply)({
        session, messages: listSessionMessages(session.session_id), memoryRecall: false, toolsEnabled: false,
        resumeToolHistory, onDelta: () => {}, fetchImpl: async () => {
          const body = { model, choices: [{ [stream ? "delta" : "message"]: { content: "The plan is ready, waiting for your approval." }, finish_reason: "stop" }] };
          return stream ? new Response(`data: ${JSON.stringify(body)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } }) : Response.json(body);
        },
      });
      assert.equal((await resume()).evidence.completion_contract.status, "satisfied");
      assert.equal(listConversationActions(session.session_id).length, actions.length);
      const proposalId = (action.result!.proposal as { proposal_id: string }).proposal_id;
      updateDagProposal(session.session_id, proposalId, current => ({ ...current, status: "superseded" }));
      await assert.rejects(resume, (error: unknown) => (error as { code?: string }).code === "conversation_invalid_approval_claim");
    }
  });
}

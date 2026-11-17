import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { conversationActionArgumentsDigest, completeConversationAction, createConversationAction, getConversationAction } from "../src/conversation-action-store.js";
import { normalizePersistedCompletionContract } from "../src/conversation-completion-contract.js";
import { completionContractForReply, completionContractToolResults } from "../src/conversation-provider.js";
import { hasSuccessfulProposalValidationRetry } from "../src/conversation-proposal-recovery.js";
import { executeConversationTool } from "../src/conversation-tools.js";
import { listAgentDags } from "../src/agent-orchestration-store.js";
import { upsertAgentDefinition } from "../src/agent-runtime-store.js";
import { getDagProposal, listSessionDagProposals, updateDagProposal } from "../src/dag-proposal-store.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { createSessionMessage, listSessionMessages } from "../src/session-message-store.js";
import { createSession } from "../src/session-store.js";
import { resetTestRoot, seedAgentProfile } from "./helpers.js";

function setup() {
  resetTestRoot();
  for (const [connectionId, models] of [["deepseek", ["deepseek-v4-pro", "deepseek-flash"]], ["quya-api", ["gpt-6.1-sol"]]] as const) {
    upsertProviderConnection({ connection_id: connectionId, name: connectionId, agent_runtime: "codex", protocol: "openai-compatible",
      base_url: "https://fixture.example", models: [...models], default_model: models[0], api_key: "fixture-only", credential_source: "managed", status: "active" });
    for (const model of models) recordProviderConnectionVerification(connectionId, { status: "verified", tested_at: new Date().toISOString(), model, duration_ms: 0, detail: "Fixture only" });
  }
  seedAgentProfile({ profile_id: "default-agent", name: "Main", description: "Main", provider_connection_id: "quya-api", agent_runtime: "codex",
    default_skills: [], allowed_tools: ["dag_propose", "agent_provision", "workspace_status", "workspace_list", "workspace_read_text", "workspace_search", "workspace_apply_operations", "workspace_run_command"], policy_tags: ["autopilot"], status: "active", metadata: {} });
  for (const [agentId, override] of [["flexible-worker", true], ["pinned-worker", false]] as const) upsertAgentDefinition({ agentId, name: agentId, createdBy: "test", version: {
    role: "worker", model_policy: { deployment_id: null, provider_connection_id: "deepseek", model: "deepseek-v4-pro", allow_runtime_override: override },
    tool_policy: { allowed_tools: ["workspace_status", "workspace_list", "workspace_read_text", "workspace_search", "workspace_apply_operations", "workspace_run_command"], denied_tools: [], max_tool_rounds: 4 },
    workspace_policy: { read: true, write: true, allowed_project_ids: [] },
  } });
  const fixture = JSON.parse(readFileSync(new URL("./fixtures/kanban-stage-parallel.json", import.meta.url), "utf8"));
  const session = createSession({ initial_message: fixture.objective, provider_connection_id: "quya-api", model: "gpt-6.1-sol" });
  createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: fixture.objective } });
  const args: Record<string, any> = { title: fixture.definition.title, objective: fixture.definition.objective, idempotency_key: "initial",
    nodes: fixture.definition.nodes.map((node: Record<string, any>) => {
      const { agent_selector, metadata, ...fields } = node;
      return { ...fields, agent_id: agent_selector ? "flexible-worker" : null, role: agent_selector?.role,
        execution_purpose: metadata.execution_purpose, evidence_mode: metadata.evidence_mode,
        requires_upstream_evidence: metadata.requires_upstream_evidence, outcome_path: metadata.outcome_path };
    }), edges: fixture.definition.edges.filter((edge: Record<string, any>) => edge.metadata.derived_from !== "depends_on")
      .map(({ metadata, ...edge }: Record<string, any>) => edge) };
  const call = (id: string, argumentsValue: Record<string, unknown>) => executeConversationTool({ session, call: { id, name: "dag_propose", arguments: argumentsValue } });
  return { session, args, call };
}

test("a corrected same-turn capability preflight clears the blocked notice without erasing audit failures", async () => {
  const { session, args, call } = setup();
  const failure = completeConversationAction({ action: createConversationAction({ workspaceId: "default", sessionId: session.session_id,
    toolCallId: "capability-preflight", toolName: "dag_propose", arguments: args, riskLevel: "T1" }),
    result: { ok: false, message: "Node pdf_delivery requires Web evidence but has no effective Web tool." }, errorCode: "agent_capability_gap" });
  const success = await call("capability-fixed", { ...args, idempotency_key: "capability-fixed" });
  assert.equal(success.content.reviewable, true);
  const original = { status: "blocked" as const, reason: String(failure.result?.message), successful_action_ids: [], failed_action_ids: [failure.action_id] };
  const normalized = normalizePersistedCompletionContract(original, "stop", session.session_id);
  assert.equal(normalized.status, "satisfied", "historical notice follows the validated later plan, including confirmed plans");
  assert.deepEqual(normalized.failed_action_ids, []);
  assert.equal(getConversationAction(session.session_id, failure.action_id)?.status, "failed");
  assert.equal(normalizePersistedCompletionContract(original, "length", session.session_id).status, "blocked");
  assert.equal(normalizePersistedCompletionContract({ ...original, status: "incomplete", reason: "The total wall-time budget was exhausted." }, "stop", session.session_id).status, "incomplete");
  const denied = completeConversationAction({ action: createConversationAction({ workspaceId: "default", sessionId: session.session_id,
    toolCallId: "permission", toolName: "workspace_apply_operations", arguments: {}, riskLevel: "T1" }), result: { ok: false }, errorCode: "workspace_write_not_authorized" });
  assert.equal(normalizePersistedCompletionContract({ ...original, failed_action_ids: [failure.action_id, denied.action_id] }, "stop", session.session_id).status, "blocked");
});

test("a same-source capability repair may merge undispatched delivery nodes while preserving model pins", async () => {
  const { session, args, call } = setup();
  const previous = structuredClone(args);
  const merged = previous.nodes.at(-1);
  previous.nodes.pop();
  previous.nodes.push({ ...merged, node_id: "old-summary" }, { ...merged, node_id: "old-delivery" });
  const failure = completeConversationAction({ action: createConversationAction({ workspaceId: "default", sessionId: session.session_id,
    toolCallId: "split-preflight", toolName: "dag_propose", arguments: previous, riskLevel: "T1" }), result: { ok: false }, errorCode: "agent_capability_gap" });
  const result = await call("merged-repair", { ...args, idempotency_key: "merged-repair" });
  assert.equal(result.content.reviewable, true);
  const success = getConversationAction(session.session_id, result.action_id)!;
  assert.equal(hasSuccessfulProposalValidationRetry(failure, [success]), true);
  const changedPin = structuredClone(failure);
  changedPin.arguments.nodes = structuredClone(previous.nodes);
  (changedPin.arguments.nodes as Array<Record<string, unknown>>).at(-1)!.model_requirement = { mode: "exact", model: "different", fallback: "forbid" };
  assert.equal(hasSuccessfulProposalValidationRetry(changedPin, [success]), false);
});

test("proposal compilation does not infer live Web evidence from a negated design requirement", async () => {
  const { session, args, call } = setup();
  for (const node of args.nodes.filter((candidate: Record<string, unknown>) => ["ux_design", "backend_architecture"].includes(String(candidate.node_id)))) {
    delete node.evidence_mode;
    node.objective += "只交付工作区设计文件，不要求下载附件或联网证据。";
  }
  const reply = await call("offline-design-proposal", args);
  assert.equal(reply.is_error, false, JSON.stringify(reply.content));
  const proposal = listSessionDagProposals(session.session_id)[0]!;
  assert.ok(proposal.dag_definition);
  for (const node of proposal.dag_definition.nodes.filter(candidate => ["ux_design", "backend_architecture"].includes(candidate.node_id))) {
    assert.equal(node.metadata.evidence_mode, "mixed");
  }
  assert.equal(listAgentDags("default", session.session_id).length, 0);
});

test("missing human objective and extensively reworded correction converge without interrupted completion", async () => {
  const { session, args, call } = setup();
  const rejected = structuredClone(args);
  delete rejected.nodes.find((node: Record<string, unknown>) => node.kind === "human_gate").objective;
  const failure = await call("missing-objective", rejected);
  assert.equal(failure.content.code, "invalid_arguments");
  const corrected = structuredClone(args);
  corrected.idempotency_key = "corrected";
  corrected.title = "Repaired Kanban development workflow";
  corrected.objective = `执行以下七节点开发流程。${args.objective}`;
  for (const node of corrected.nodes) node.objective = `本节点职责：${node.objective}`;
  const success = await call("corrected", corrected);
  assert.equal(success.is_error, false, JSON.stringify(success.content));
  assert.equal(success.content.reviewable, true);
  const saved = getDagProposal(session.session_id, String((success.content.proposal as Record<string, unknown>).proposal_id))!;
  const action = getConversationAction(session.session_id, success.action_id)!;
  assert.equal(saved.metadata.arguments_digest, conversationActionArgumentsDigest(action.arguments));
  assert.equal(saved.metadata.capability_gap_count, 0);
  assert.equal(hasSuccessfulProposalValidationRetry(getConversationAction(session.session_id, failure.action_id), [action]), true);
  const contract = completionContractForReply({ session, text: "The plan is ready for review.", finishReason: "stop", continuationLimitReached: false,
    toolRoundLimitReached: false, toolResults: completionContractToolResults(session, [failure, success], []) });
  assert.equal(contract.status, "satisfied", contract.reason);
  const historical = normalizePersistedCompletionContract({ status: "incomplete", reason: "The Provider returned 1 unresolved tool action failure(s); the task is not complete until they are resolved.",
    successful_action_ids: [success.action_id], failed_action_ids: [failure.action_id] }, "stop", session.session_id);
  assert.equal(historical.status, "satisfied");
  createSessionMessage({ session_id: session.session_id, role: "orchestrator", kind: "text", content: {
    text: "The corrected plan is ready.", finish_reason: "stop", completion_contract: { ...historical, status: "incomplete",
      reason: "The Provider returned 1 unresolved tool action failure(s); the task is not complete until they are resolved.", failed_action_ids: [failure.action_id] },
  } });
  assert.equal((listSessionMessages(session.session_id).at(-1)!.content.completion_contract as { status: string }).status, "satisfied");
  assert.equal(getConversationAction(session.session_id, failure.action_id)?.status, "failed");
  assert.equal(listAgentDags("default", session.session_id).length, 0);
});

test("a current route-blocked draft can be repaired in the originating user turn, but not stale or approved plans", async () => {
  const { session, args, call } = setup();
  const initial = await call("initial", args);
  const initialId = String((initial.content.proposal as Record<string, unknown>).proposal_id);
  createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "Please revise this plan to clarify human rejection rework." } });
  const blocked = structuredClone(args);
  blocked.idempotency_key = "route-blocked";
  blocked.supersedes_proposal_id = initialId;
  for (const node of blocked.nodes) if (node.agent_id) node.agent_id = "pinned-worker";
  const draftResult = await call("blocked", blocked);
  assert.equal(draftResult.is_error, false, JSON.stringify(draftResult.content));
  assert.equal(draftResult.content.reviewable, false);
  const draftId = String((draftResult.content.proposal as Record<string, unknown>).proposal_id);
  assert.equal(getDagProposal(session.session_id, draftId)?.status, "draft");
  const repaired = { ...args, idempotency_key: "route-repair", supersedes_proposal_id: draftId };
  const legacyConflict = completeConversationAction({ action: createConversationAction({ workspaceId: "default", sessionId: session.session_id,
    toolCallId: "legacy-draft-rejection", toolName: "dag_propose", arguments: repaired, riskLevel: "T1" }), result: { ok: false }, errorCode: "dag_proposal_revision_conflict" });
  const historical = createSessionMessage({ session_id: session.session_id, role: "orchestrator", kind: "text", content: { text: "The draft needs repair.", finish_reason: "stop",
    completion_contract: { status: "incomplete", reason: "The Provider returned 1 unresolved tool action failure(s); the task is not complete until they are resolved.",
      successful_action_ids: [draftResult.action_id], failed_action_ids: [legacyConflict.action_id] } } });
  const success = await call("repaired", repaired);
  assert.equal(success.is_error, false, JSON.stringify(success.content));
  assert.equal(success.content.reviewable, true);
  assert.equal(success.content.revision_applied, true);
  assert.equal(hasSuccessfulProposalValidationRetry(legacyConflict, [getConversationAction(session.session_id, success.action_id)!]), true);
  assert.equal((listSessionMessages(session.session_id).find(message => message.message_id === historical.message_id)!.content.completion_contract as { status: string }).status, "satisfied");
  const readyId = String((success.content.proposal as Record<string, unknown>).proposal_id);
  assert.equal(getDagProposal(session.session_id, draftId)?.superseded_by_proposal_id, readyId);
  const sameTurn = await call("ready-same-turn", { ...repaired, idempotency_key: "ready-same-turn", supersedes_proposal_id: readyId });
  assert.equal(sameTurn.content.code, "dag_proposal_revision_conflict");
  const stale = await call("stale", { ...repaired, idempotency_key: "stale" });
  assert.equal(stale.content.code, "dag_proposal_revision_conflict");
  assert.equal(listSessionDagProposals(session.session_id).filter(proposal => proposal.status === "review_ready").length, 1);
  updateDagProposal(session.session_id, readyId, proposal => ({ ...proposal, status: "confirmed" }));
  const confirmed = await call("confirmed", { ...repaired, idempotency_key: "confirmed", supersedes_proposal_id: readyId });
  assert.equal(confirmed.content.code, "dag_proposal_revision_conflict");
  assert.equal(listAgentDags("default", session.session_id).length, 0);
});

for (const variant of ["same-turn", "invalid-json", "invalid-json-other-user", "other-user", "other-user-identical", "changed-route", "runtime", "permission", "forged", "stale-target", "draft-target"] as const) {
  test(`planning lineage recovery preserves unrelated or unsafe failures: ${variant}`, async () => {
    const { session, args, call } = setup();
    const failure = completeConversationAction({ action: createConversationAction({ workspaceId: "default", sessionId: session.session_id, toolCallId: "rejected", toolName: "dag_propose",
      arguments: variant.startsWith("invalid-json") ? { _invalid_json: '{"nodes":[' } : { ...args, ...(variant === "stale-target" ? { supersedes_proposal_id: "foreign-proposal" } : {}) }, riskLevel: "T1" }), result: { ok: false },
      errorCode: variant === "runtime" ? "tool_execution_failed" : variant === "permission" ? "tool_not_allowed" : variant === "stale-target" ? "dag_proposal_revision_conflict" : "invalid_arguments" });
    if (variant.includes("other-user")) createSessionMessage({ session_id: session.session_id, role: "user", kind: "text", content: { text: "Create a different workflow instead." } });
    const corrected = structuredClone(args);
    corrected.idempotency_key = "corrected";
    if (variant !== "other-user-identical") corrected.title = "New wording";
    if (variant === "changed-route") corrected.nodes[0].model_requirement.model = "deepseek-flash";
    if (variant === "draft-target") for (const node of corrected.nodes) if (node.agent_id) node.agent_id = "pinned-worker";
    const result = await call("success", corrected);
    assert.equal(result.is_error, false, JSON.stringify(result.content));
    const success = getConversationAction(session.session_id, result.action_id)!;
    if (variant === "forged") success.arguments = { ...success.arguments, title: "Tampered arguments" };
    assert.equal(hasSuccessfulProposalValidationRetry(failure, [success]), variant === "same-turn" || variant === "invalid-json");
  });
}

import assert from "node:assert/strict";
import test from "node:test";
import { resolveAgentCapabilities } from "../src/agent-capability-resolver.js";
import { buildProposalAgentRequirements } from "../src/dag-proposal-store.js";
import { createAgentBindingSnapshot, getPublishedAgentVersion, upsertAgentDefinition } from "../src/agent-runtime-store.js";
import {
  answerMissionInterviewQuestion,
  evaluateInterviewPolicy,
  synchronizeMissionInterview,
} from "../src/interview-policy.js";
import { synchronizeMissionEvolution } from "../src/mission-evolution.js";
import {
  listExecutionShapeDecisions,
  listMissionDeltas,
  listMissionSpecRevisions,
} from "../src/orchestration-fact-store.js";
import {
  evaluateExecutionShapePolicy,
  synchronizeExecutionShapeDecision,
} from "../src/orchestration-policy.js";
import { recordProviderConnectionVerification, upsertProviderConnection } from "../src/provider-connection-store.js";
import { upsertSkill } from "../src/registry-store.js";
import type {
  AgentRequirement,
  DagDefinition,
  DagDefinitionNode,
  InterviewDecisionRecord,
  MissionSpecContract,
  MissionSpecRevisionRecord,
} from "../src/types.js";
import { getJson, postJson, resetTestRoot, startTestServer } from "./helpers.js";

function missionSpec(overrides: Partial<MissionSpecContract> = {}): MissionSpecContract {
  return {
    specId: "mission_spec:session-p0",
    missionId: "session-p0",
    sessionId: "session-p0",
    schemaVersion: 1,
    title: "Build a product",
    status: "draft",
    objective: "Build a small product",
    sourceBrief: "Build a small product",
    constraints: [],
    requestedOutputs: [],
    openQuestions: [],
    decisionFocus: null,
    route: { activeRevision: null, activeOption: null, latestRevision: null, confirmedRevision: null, confirmedOption: null, selectedTemplateId: null, selectedTemplateName: null, alternativeAvailable: false, stale: false, staleReason: null },
    pipelineSummary: { total: 0, ready: 0, active: 0, blocked: 0, completed: 0, primaryAgentLabels: [] },
    checkpointSummary: { total: 0, completed: 0, active: 0, pending: 0, labels: [] },
    revisionLineage: { sourceRevision: null, sourceOption: null, latestRevision: null, confirmedRevision: null, confirmedOption: null },
    activeRunId: null,
    latestMessageId: "message-1",
    latestUserMessageId: "message-1",
    latestPlanMessageId: null,
    createdAt: "2026-07-19T00:00:00.000Z",
    updatedAt: "2026-07-19T00:00:00.000Z",
    ...overrides,
  };
}

function skipInterview(revision: MissionSpecRevisionRecord): InterviewDecisionRecord {
  return evaluateInterviewPolicy({
    revision,
    delta: {
      schema_version: 1,
      delta_id: "delta-skip",
      mission_id: revision.mission_id,
      session_id: revision.session_id,
      from_revision_id: revision.parent_revision_id,
      to_revision_id: revision.revision_id,
      source_message_id: revision.source_message_id,
      classification: "material",
      changed_fields: ["objective"],
      changes: [],
      requires_interview_reassessment: true,
      requires_orchestration_reassessment: true,
      invalidates_confirmed_proposal: false,
      evidence: [],
      created_at: revision.created_at,
    },
  }).decision;
}

test("Mission Evolution stores semantic revisions and deduplicates operational refreshes", () => {
  resetTestRoot();
  const first = synchronizeMissionEvolution({ missionSpec: missionSpec(), createdAt: "2026-07-19T00:00:00.000Z" });
  assert.equal(first.delta.classification, "baseline");
  const duplicate = synchronizeMissionEvolution({
    missionSpec: missionSpec({ status: "running", updatedAt: "2026-07-19T00:01:00.000Z" }),
    createdAt: "2026-07-19T00:01:00.000Z",
  });
  assert.equal(duplicate.created, false);
  assert.equal(duplicate.revision.revision, 1);
  const changed = synchronizeMissionEvolution({
    missionSpec: missionSpec({ objective: "Build and test a product", requestedOutputs: ["application", "test report"] }),
    createdAt: "2026-07-19T00:02:00.000Z",
  });
  assert.equal(changed.delta.classification, "material");
  assert.ok(changed.delta.changed_fields.includes("objective"));
  assert.equal(listMissionSpecRevisions("session-p0").length, 2);
  assert.equal(listMissionDeltas("session-p0").length, 2);
});

test("Interview Policy skips complete briefs and asks one recommended question at a time", () => {
  resetTestRoot();
  const baseline = synchronizeMissionEvolution({ missionSpec: missionSpec() });
  const skipped = synchronizeMissionInterview({ revision: baseline.revision, delta: baseline.delta });
  assert.equal(skipped.decision.mode, "skip");
  assert.equal(skipped.interview.status, "ready");

  const changed = synchronizeMissionEvolution({
    missionSpec: missionSpec({ openQuestions: ["What acceptance criteria should be used?"] }),
  });
  const focused = synchronizeMissionInterview({ revision: changed.revision, delta: changed.delta });
  assert.equal(focused.decision.mode, "focused");
  assert.equal(focused.interview.questions.length, 1);
  assert.ok(focused.interview.questions[0]?.recommended_answer);
  const answered = answerMissionInterviewQuestion({
    sessionId: "session-p0",
    questionId: focused.interview.questions[0]!.question_id,
    answer: "All automated tests must pass.",
    answerSource: "user",
  });
  assert.equal(answered.status, "ready");
  assert.equal(answered.readiness_score, 100);
});

test("Execution Shape separates temporary delegation from a durable DAG and preserves DAG hysteresis", () => {
  resetTestRoot();
  const directRevision = synchronizeMissionEvolution({ missionSpec: missionSpec({ sourceBrief: "Change the button color to green." }) }).revision;
  const direct = evaluateExecutionShapePolicy({ revision: directRevision, interviewDecision: skipInterview(directRevision) });
  assert.equal(direct.recommended_shape, "direct");
  assert.equal(direct.selected_shape, "direct");

  const delegatedRevision = synchronizeMissionEvolution({ missionSpec: missionSpec({ sourceBrief: "Run two research agents in parallel and summarize their findings." }) }).revision;
  const delegated = evaluateExecutionShapePolicy({ revision: delegatedRevision, interviewDecision: skipInterview(delegatedRevision), autonomyMode: "assisted" });
  assert.equal(delegated.recommended_shape, "durable_dag");
  assert.equal(delegated.selected_shape, null);

  const dagRevision = synchronizeMissionEvolution({ missionSpec: missionSpec({ sourceBrief: "Build a long-running multi-agent workflow with checkpoints, reviewer acceptance, and recovery." }) }).revision;
  const dag = synchronizeExecutionShapeDecision({ revision: dagRevision, interviewDecision: skipInterview(dagRevision), autonomyMode: "assisted" });
  assert.equal(dag.decision.recommended_shape, "durable_dag");
  assert.equal(dag.decision.selected_shape, null);
  assert.equal(dag.decision.selection_status, "recommended");
  assert.equal(dag.decision.proposal_source, "dynamic");

  const smallerRevision = synchronizeMissionEvolution({ missionSpec: missionSpec({ sourceBrief: "Finish the remaining work." }) }).revision;
  const retained = synchronizeExecutionShapeDecision({ revision: smallerRevision, interviewDecision: skipInterview(smallerRevision), autonomyMode: "assisted" });
  assert.equal(retained.decision.recommended_shape, "direct");
  assert.equal(retained.decision.selected_shape, "direct");
  assert.equal(retained.decision.proposal_source, null);
  assert.equal(retained.decision.reason_codes.includes("durable_dag_hysteresis"), false);
  assert.equal(listExecutionShapeDecisions("session-p0").length, 2);
});

test("Execution Shape keeps unassigned multi-step work direct and exposes an explicit Proposal", () => {
  const eligibleRevision = synchronizeMissionEvolution({
    missionSpec: missionSpec({
      sessionId: "session-workflow-suggestion",
      missionId: "mission-workflow-suggestion",
      sourceBrief: "Run research, implementation, and tests with checkpoints and independent review.",
    }),
  }).revision;
  const suggested = evaluateExecutionShapePolicy({
    revision: eligibleRevision,
    interviewDecision: skipInterview(eligibleRevision),
    autonomyMode: "assisted",
  });
  assert.equal(suggested.recommended_shape, "direct");
  assert.equal(suggested.selected_shape, "direct");
  assert.equal(suggested.proposal_source, null);
  assert.equal(suggested.selection_status, "automatic");

  const explicitRevision = synchronizeMissionEvolution({
    missionSpec: missionSpec({
      sessionId: "session-workflow-request",
      missionId: "mission-workflow-request",
      sourceBrief: "Create a DAG Workflow for research, implementation, tests, and review.",
    }),
  }).revision;
  const authorized = evaluateExecutionShapePolicy({
    revision: explicitRevision,
    interviewDecision: skipInterview(explicitRevision),
    autonomyMode: "assisted",
  });
  assert.equal(authorized.recommended_shape, "durable_dag");
  assert.equal(authorized.selected_shape, null);
  assert.equal(authorized.proposal_source, "dynamic");
});

test("Agent Capability Resolver binds only a ready Agent and exposes real capability gaps", () => {
  resetTestRoot();
  const connection = upsertProviderConnection({ connection_id: "p0-provider", name: "P0 Provider", agent_runtime: "glm", provider: "glm", protocol: "openai-compatible", base_url: "https://provider.example", models: ["p0-model"], default_model: "p0-model", api_key: "test-secret", credential_source: "managed", credential_env: "GLM_API_KEY", status: "active", metadata: {} });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "test", duration_ms: 1, model: "p0-model" });
  upsertAgentDefinition({
    agentId: "spreadsheet-specialist",
    name: "Spreadsheet Specialist",
    createdBy: "test",
    version: {
      role: "specialist",
      model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "p0-model", allow_runtime_override: false },
      tool_policy: { allowed_tools: ["workspace_read_text"], denied_tools: [], max_tool_rounds: 8 },
      workspace_policy: { read: true, write: false, allowed_project_ids: [] },
      metadata: { capability_tags: ["spreadsheet"] },
    },
  });
  upsertSkill({
    skill_id: "coding-agent",
    name: "Coding Agent",
    description: "Dynamically activatable coding workflow.",
    category: "general",
    allowed_tools: ["workspace_read_text"],
    input_schema: {},
    output_contract: {},
    tags: ["coding"],
    status: "active",
    metadata: {},
  });
  const requirement: AgentRequirement = {
    requirement_id: "spreadsheet-node",
    node_id: "spreadsheet-node",
    preferred_agent_id: null,
    preferred_agent_version: null,
    role: "specialist",
    capability_tags: ["spreadsheet"],
    required_skills: [],
    required_tools: ["workspace_read_text"],
    model_constraints: { provider_connection_id: null, model: null, minimum_context_window: null },
    memory_policy: {},
    permission_policy: { workspace_read: true, workspace_write: false, autonomy_ceiling: null },
    isolation_requirement: "auto",
    input_contract: {},
    output_contract: {},
  };
  const ready = resolveAgentCapabilities({ workspaceId: "default", missionId: "session-p0", sessionId: "session-p0", missionRevisionId: "revision-1", requirements: [requirement], availableToolNames: ["workspace_read_text"] });
  assert.equal(ready.status, "ready", JSON.stringify({ candidates: ready.candidates, gaps: ready.gaps }, null, 2));
  assert.equal(ready.selected_bindings[requirement.requirement_id]?.agent_id, "spreadsheet-specialist");

  const dynamicSkill = resolveAgentCapabilities({ workspaceId: "default", missionId: "session-p0", sessionId: "session-p0", missionRevisionId: "revision-dynamic-skill", requirements: [{ ...requirement, requirement_id: "coding-node", required_skills: ["coding-agent"] }], availableToolNames: ["workspace_read_text"] });
  assert.equal(dynamicSkill.status, "ready", JSON.stringify({ candidates: dynamicSkill.candidates, gaps: dynamicSkill.gaps }, null, 2));

  const bundledArtifact = resolveAgentCapabilities({ workspaceId: "default", missionId: "session-p0", sessionId: "session-p0", missionRevisionId: "revision-bundled-artifact", requirements: [{ ...requirement, requirement_id: "document-node", required_skills: ["artifact-document"] }], availableToolNames: ["workspace_read_text", "workspace_list", "document_create"] });
  assert.equal(bundledArtifact.status, "blocked", JSON.stringify({ candidates: bundledArtifact.candidates, gaps: bundledArtifact.gaps }, null, 2));
  assert.ok(bundledArtifact.gaps.some((gap) => gap.kind === "tool" && gap.value === "document_create"));

  upsertAgentDefinition({
    agentId: "document-specialist",
    name: "Document Specialist",
    createdBy: "test",
    version: {
      role: "specialist",
      model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "p0-model", allow_runtime_override: false },
      tool_policy: { allowed_tools: ["workspace_read_text", "workspace_list", "document_create"], denied_tools: [], max_tool_rounds: 8 },
      workspace_policy: { read: true, write: false, allowed_project_ids: [] },
      metadata: { capability_tags: ["spreadsheet"] },
    },
  });
  const repairedArtifact = resolveAgentCapabilities({ workspaceId: "default", missionId: "session-p0", sessionId: "session-p0", missionRevisionId: "revision-artifact-repaired", requirements: [{ ...requirement, requirement_id: "document-repaired", preferred_agent_id: "document-specialist", required_skills: ["artifact-document"] }], availableToolNames: ["workspace_read_text", "workspace_list", "document_create"] });
  assert.equal(repairedArtifact.status, "ready", JSON.stringify(repairedArtifact.gaps));
  assert.equal(repairedArtifact.selected_bindings["document-repaired"]?.agent_id, "document-specialist");

  const blocked = resolveAgentCapabilities({ workspaceId: "default", missionId: "session-p0", sessionId: "session-p0", missionRevisionId: "revision-2", requirements: [{ ...requirement, requirement_id: "unknown-skill-node", required_skills: ["skill-not-installed"] }], availableToolNames: ["workspace_read_text"] });
  assert.equal(blocked.status, "blocked");
  assert.ok(blocked.gaps.some((gap) => gap.kind === "skill" && gap.value === "skill-not-installed"));

  const roleBlocked = resolveAgentCapabilities({
    workspaceId: "default",
    missionId: "session-p0",
    sessionId: "session-p0",
    missionRevisionId: "revision-3",
    requirements: [{ ...requirement, requirement_id: "worker-role-node", role: "worker", preferred_agent_id: "spreadsheet-specialist" }],
    availableToolNames: ["workspace_read_text"],
  });
  assert.equal(roleBlocked.status, "ready");
  assert.deepEqual(roleBlocked.selected_bindings["worker-role-node"], {
    agent_id: "spreadsheet-specialist",
    agent_version: 1,
  });
  assert.equal(roleBlocked.gaps.length, 0);

  const pinnedV1 = getPublishedAgentVersion("spreadsheet-specialist")!;
  const publishedV2 = upsertAgentDefinition({
    agentId: "spreadsheet-specialist",
    name: "Spreadsheet Specialist",
    createdBy: "test",
    version: {
      role: "specialist",
      model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "p0-model", allow_runtime_override: false },
      tool_policy: { allowed_tools: ["workspace_read_text", "workspace_run_command"], denied_tools: [], max_tool_rounds: 8 },
      workspace_policy: { read: true, write: true, allowed_project_ids: [] },
      metadata: { capability_tags: ["spreadsheet"] },
    },
  });
  assert.ok(publishedV2.version.version > pinnedV1.version);
  const pinnedBlocked = resolveAgentCapabilities({
    workspaceId: "default",
    missionId: "session-p0",
    sessionId: "session-p0",
    missionRevisionId: "revision-4",
    requirements: [{
      ...requirement,
      requirement_id: "pinned-v1-node",
      preferred_agent_id: "spreadsheet-specialist",
      preferred_agent_version: pinnedV1.version,
      required_tools: ["workspace_run_command"],
      permission_policy: { workspace_read: true, workspace_write: true, autonomy_ceiling: "assisted" },
    }],
    availableToolNames: ["workspace_read_text", "workspace_run_command"],
  });
  assert.equal(pinnedBlocked.status, "blocked");
  assert.equal(pinnedBlocked.selected_bindings["pinned-v1-node"], null);
  assert.ok(pinnedBlocked.gaps.some((gap) => gap.kind === "tool" && gap.value === "workspace_run_command"));
});

for (const scenario of [
  { name: "enabled web tools satisfy research without a metadata label", ready: true },
  { name: "a missing Agent tool still blocks research", ready: false, allowedTools: ["web_search"] },
  { name: "a node whitelist cannot borrow another tool from the Agent", ready: false, requiredTools: ["web_search"] },
  { name: "an Agent denial still blocks research", ready: false, deniedTools: ["web_fetch"] },
  { name: "a disabled registry tool still blocks research", ready: false, availableTools: ["web_search"] },
  { name: "the Main Agent delegation ceiling still blocks research", ready: false, parentTools: ["web_search"] },
  { name: "an unknown specialist label is not inferred from web tools", ready: false, tag: "industry_expert" },
  { name: "a published specialist label remains supported", ready: true, tag: "industry_expert", declaredTags: ["industry_expert"] },
]) test(`Agent operational capabilities: ${scenario.name}`, () => {
  resetTestRoot();
  const connection = upsertProviderConnection({ connection_id: "research-provider", name: "Research Provider", agent_runtime: "glm", provider: "glm",
    protocol: "openai-compatible", base_url: "https://provider.example", models: ["research-model"], default_model: "research-model", api_key: "test-secret",
    credential_source: "managed", credential_env: "GLM_API_KEY", status: "active", metadata: {} });
  recordProviderConnectionVerification(connection.connection_id, { status: "verified", tested_at: new Date().toISOString(), detail: "test", duration_ms: 1, model: "research-model" });
  const tools = ["web_search", "web_fetch"];
  upsertAgentDefinition({ agentId: "general-research-worker", name: "General worker", createdBy: "test", version: {
    role: "worker", model_policy: { deployment_id: null, provider_connection_id: connection.connection_id, model: "research-model", allow_runtime_override: false },
    tool_policy: { allowed_tools: scenario.allowedTools || tools, denied_tools: scenario.deniedTools || [], max_tool_rounds: 8 },
    workspace_policy: { read: false, write: false, allowed_project_ids: [] }, metadata: { capability_tags: scenario.declaredTags || [] },
  } });
  const binding = createAgentBindingSnapshot({ agentId: "general-research-worker", agentVersion: 1 });
  const requirement: AgentRequirement = { requirement_id: "research", node_id: "research", preferred_agent_id: "general-research-worker",
    preferred_agent_version: 1, role: "worker", capability_tags: [scenario.tag || "web_research"], required_skills: [],
    required_tools: scenario.requiredTools || tools, required_tools_explicit: true,
    model_constraints: { provider_connection_id: null, model: null, minimum_context_window: null }, memory_policy: {},
    permission_policy: { workspace_read: false, workspace_write: false, autonomy_ceiling: null }, isolation_requirement: "auto", input_contract: {}, output_contract: {} };
  const plan = resolveAgentCapabilities({ workspaceId: "default", missionId: "research-mission", sessionId: "research-session", missionRevisionId: "r1",
    requirements: [requirement], availableToolNames: scenario.availableTools || tools,
    ...(scenario.parentTools ? { orchestratorBinding: { ...binding, tool_policy: { ...binding.tool_policy, allowed_tools: scenario.parentTools } } } : {}),
  });
  assert.equal(plan.status, scenario.ready ? "ready" : "blocked", JSON.stringify(plan.gaps));
  const candidate = plan.candidates.research!.find(item => item.agent_id === "general-research-worker")!;
  assert.equal(candidate.readiness, scenario.ready ? "ready" : "blocked");
  if (scenario.ready) {
    assert.ok(candidate.matched_capabilities.includes(scenario.tag || "web_research"));
    assert.equal(plan.gaps.length, 0);
  } else {
    assert.equal(plan.selected_bindings.research, null);
    assert.ok(plan.gaps.some(gap => gap.blocking));
  }
});

test("DAG proposal derives Workspace permissions only from declared Workspace tools", () => {
  const baseNode: DagDefinitionNode = {
    node_id: "state-only",
    name: "State-only analysis",
    kind: "agent_task",
    objective: "Analyze declared input",
    depends_on: [], join_policy: "all", join_quorum: null, condition: null,
    state_input: {}, state_output: [], human_gate: null,
    retry_policy: { max_attempts: 1, backoff_seconds: 0 },
    max_tool_rounds: null, max_runtime_seconds: null, reviewer_node_id: null,
    agent_selector: { agent_id: "analyst", agent_version: 1, role: "specialist", capability_tags: [] },
    allowed_skills: [],
    allowed_tools: [],
    autonomy_mode: "assisted",
    input_contract: {},
    output_contract: {},
    metadata: {},
  };
  const definition: DagDefinition = {
    definition_id: "permission-shape",
    schema_version: 1, revision: 1, source: { kind: "manual", template_id: null, message_id: null },
    title: "Permission shape", objective: "Check workspace permissions", edges: [],
    state_schema: {}, initial_state: {}, policy: {}, metadata: {}, created_at: "2026-09-25T00:00:00.000Z",
    nodes: [
      baseNode,
      { ...baseNode, node_id: "workspace-reader", allowed_tools: ["workspace_read_text"] },
      { ...baseNode, node_id: "workspace-writer", allowed_tools: ["workspace_apply_operations"] },
    ],
  };
  const requirements = buildProposalAgentRequirements({ definition, assignments: [] });
  assert.deepEqual(requirements[0].permission_policy, {
    workspace_read: false,
    workspace_write: false,
    autonomy_ceiling: "assisted",
  });
  assert.deepEqual(requirements[1].permission_policy, {
    workspace_read: true,
    workspace_write: false,
    autonomy_ceiling: "assisted",
  });
  assert.deepEqual(requirements[2].permission_policy, {
    workspace_read: true,
    workspace_write: true,
    autonomy_ceiling: "assisted",
  });
});

test("Orchestration State API exposes current facts and optional decision history", async () => {
  resetTestRoot();
  const server = await startTestServer();
  try {
    const created = await postJson(`${server.baseUrl}/api/sessions`, {
      initial_message: "Build a small product with a clear acceptance report.",
    });
    assert.equal(created.status, 201);
    const sessionId = created.body.session.session_id;
    const state = await getJson(`${server.baseUrl}/api/missions/${sessionId}/orchestration-state?history=true`);
    assert.equal(state.status, 200);
    assert.equal(state.body.current.mission_revision.revision, 1);
    assert.equal(state.body.current.mission_delta.classification, "baseline");
    assert.ok(state.body.current.interview_decision);
    assert.ok(state.body.current.execution_shape_decision);
    assert.equal(state.body.history.mission_revisions.length, 1);
    assert.equal(state.body.history.execution_shape_decisions.length, 1);
  } finally {
    await server.close();
  }
});

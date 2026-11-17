import assert from "node:assert/strict";
import test from "node:test";
import { dagDefinitionFromWorkflowTemplate } from "../src/orchestration-protocol.js";
import { compileRunPlan } from "../src/run-plan-compiler.js";
import type { WorkflowTemplateRecord } from "../src/types.js";
import { resetTestRoot } from "./helpers.js";

function parityTemplate(): WorkflowTemplateRecord {
  const timestamp = "2026-07-28T00:00:00.000Z";
  return {
    template_id: "runtime-agent-dag-parity",
    version: 1,
    name: "Runtime parity",
    status: "published",
    description: "Compare a conditional workflow at the legacy plan boundary and AgentDag boundary.",
    workspace_scope: "default",
    input_schema: { type: "object", properties: { approved: { type: "boolean" } }, required: ["approved"] },
    policy: { max_parallel_nodes: 2, default_timeout_seconds: 300, budget_policy: {}, approval_policy: {} },
    agent_profile_bindings: {},
    nodes: [
      { id: "decide", name: "Decide", type: "condition", agent_profile: null, allowed_skills: [], config: { condition: { path: "approved", operator: "truthy" } }, retry_policy: { max_attempts: 1, backoff_seconds: 0 }, timeout_seconds: 60, parallelism: 1, approval_kind: null, human_input_schema: null },
      { id: "accept", name: "Accept", type: "end", agent_profile: null, allowed_skills: [], config: {}, retry_policy: { max_attempts: 1, backoff_seconds: 0 }, timeout_seconds: 60, parallelism: 1, approval_kind: null, human_input_schema: null },
      { id: "reject", name: "Reject", type: "end", agent_profile: null, allowed_skills: [], config: {}, retry_policy: { max_attempts: 1, backoff_seconds: 0 }, timeout_seconds: 60, parallelism: 1, approval_kind: null, human_input_schema: null },
    ],
    edges: [
      { from: "decide", from_port: "true", to: "accept", to_port: "input", condition: { kind: "always" }, label: "approved" },
      { from: "decide", from_port: "false", to: "reject", to_port: "input", condition: { kind: "always" }, label: "rejected" },
    ],
    metadata: {},
    created_at: timestamp,
    updated_at: timestamp,
    published_at: timestamp,
  };
}

test("RuntimeEngine plan and AgentDag compilation preserve workflow topology and roots", () => {
  resetTestRoot();
  const template = parityTemplate();
  const legacyPlan = compileRunPlan({
    run_id: "parity-run",
    template_id: template.template_id,
    template_version: template.version,
    workspace_id: "default",
    requested_by: "test",
    intent: template.description,
    inputs: { approved: true },
    status: "queued",
    current_summary: "",
    waiting_reason: null,
    blocked_reason: null,
    last_event_id: null,
    proposal_id: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    started_at: null,
    finished_at: null,
  }, template);
  const definition = dagDefinitionFromWorkflowTemplate({ template, objective: template.description });

  assert.deepEqual(
    definition.nodes.map((node) => node.node_id).sort(),
    legacyPlan.compiled_nodes.map((node) => node.node_id).sort(),
  );
  assert.deepEqual(
    definition.nodes.filter((node) => !node.depends_on.length).map((node) => node.node_id),
    legacyPlan.frontier.map((nodeRunId) => legacyPlan.compiled_nodes.find((node) => node.node_run_id === nodeRunId)?.node_id),
  );
  assert.deepEqual(
    definition.edges.map((edge) => [edge.from_node_id, edge.from_port, edge.to_node_id, edge.to_port, edge.label]),
    legacyPlan.edges.map((edge) => [edge.from, edge.from_port || "success", edge.to, edge.to_port || "input", edge.label || null]),
  );
});

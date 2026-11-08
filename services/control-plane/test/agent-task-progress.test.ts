import assert from "node:assert/strict";
import test from "node:test";
import { isProviderTransportInterruption, taskBusinessProgressKey } from "../src/agent-task-progress.js";
import type { ConversationProviderEvidence } from "../src/conversation-provider.js";
import type { AgentArtifactReference } from "../src/types.js";

test("zero-tool incomplete work is distinct from a transport failure", () => {
  const evidence = (reason: string, extra = {}) => ({ tool_rounds: 0, finish_reason: "stop", completion_contract: { status: "incomplete", reason, failed_action_ids: [] }, ...extra }) as unknown as ConversationProviderEvidence;
  assert.equal(isProviderTransportInterruption(evidence("Required report is missing.")), false);
  assert.equal(isProviderTransportInterruption(evidence("provider_interrupted")), true);
  assert.equal(isProviderTransportInterruption(evidence("Provider interrupted after 3 completed tool rounds; resume.")), true);
  assert.equal(isProviderTransportInterruption(evidence("provider_interrupted", { budget_limit_reached: true })), false);
  assert.equal(isProviderTransportInterruption(evidence("provider_interrupted", { completion_contract: { status: "incomplete", reason: "provider_interrupted", failed_action_ids: ["action-failed"] } })), false);
});

test("business progress tracks deliverables and action evidence independently of prose", () => {
  const baseline = { missingArtifacts: ["report.md"], issues: ["Missing required deliverables: report.md."], qualityIssues: [], artifacts: [], actionEvidence: [] };
  assert.equal(taskBusinessProgressKey(baseline), taskBusinessProgressKey({ ...baseline }));
  assert.equal(taskBusinessProgressKey(baseline), taskBusinessProgressKey({ ...baseline, issues: ["A differently worded promise on attempt 9."], qualityIssues: ["Changed prose."] }));
  assert.notEqual(taskBusinessProgressKey(baseline), taskBusinessProgressKey({ ...baseline, missingArtifacts: [] }));
  assert.notEqual(taskBusinessProgressKey(baseline), taskBusinessProgressKey({ ...baseline, actionEvidence: [{ tool_name: "web_fetch", arguments_digest: "primary-source", status: "succeeded" }] }));
  const artifact: AgentArtifactReference = { artifact_id: "report", name: "report.md", uri: "workspace://report.md", kind: "file", mime_type: "text/markdown", sha256: "first-content", size_bytes: 100, producer_agent_run_id: null, metadata: {} };
  assert.notEqual(taskBusinessProgressKey({ ...baseline, artifacts: [artifact] }), taskBusinessProgressKey({ ...baseline, artifacts: [{ ...artifact, sha256: "revised-content" }] }));
});

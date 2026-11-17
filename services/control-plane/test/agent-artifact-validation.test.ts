import assert from "node:assert/strict";
import test from "node:test";
import { artifactValidationContractIssues } from "../src/agent-dag-runner.js";
import { compileContractSchema, expectedContractArtifacts } from "../src/dag-state-contract.js";
import type { AgentTaskRecord, AgentArtifactReference } from "../src/types.js";

test("actual workbook shape gates completion; a total cannot replace required fee details", () => {
  const contract = { artifact_validations: { "report.xlsx": { type: "object", required: ["sheet_count", "sheets"], properties: {
    sheet_count: { const: 5 }, sheets: { type: "array", contains: { type: "object", required: ["name", "row_count"], properties: {
      name: { const: "Fees" }, row_count: { minimum: 27 },
    } } },
  } } } };
  const task = { expected_output: contract } as unknown as AgentTaskRecord;
  const artifact = { name: "report.xlsx", sha256: "persisted-sha", metadata: {
    artifact_worker_action_id: "actual-worker", artifact_worker_validation: { sheet_count: 1, sheets: [{ name: "Fees", row_count: 1 }] },
  } } as unknown as AgentArtifactReference;
  assert.equal(compileContractSchema(contract, "output"), null, "Worker validation metadata must not become a model-output field");
  assert.deepEqual(expectedContractArtifacts(contract), ["report.xlsx"]);
  assert.match(artifactValidationContractIssues(task, [artifact]).join(), /does not satisfy/);
  artifact.metadata.artifact_worker_validation = { sheet_count: 5, sheets: [{ name: "Fees", row_count: 27 }] };
  assert.deepEqual(artifactValidationContractIssues(task, [artifact]), []);
  artifact.metadata.generated_artifact_sha256 = artifact.sha256;
  artifact.sha256 = null;
  assert.deepEqual(artifactValidationContractIssues(task, [artifact]), [], "immutable older results retain the Worker digest in metadata");
  artifact.metadata.artifact_worker_action_id = null;
  assert.match(artifactValidationContractIssues(task, [artifact]).join(), /no persisted Worker/);
  assert.match(artifactValidationContractIssues(task, []).join(), /no persisted Worker/);
});

test("malformed file validation is rejected when the plan is compiled", () => {
  assert.throws(() => compileContractSchema({ artifact_validations: [] }, "output"), /must map/);
  assert.throws(() => compileContractSchema({ artifact_validations: { "a.xlsx": { type: "not-a-type" } } }, "output"), /JSON Schema/);
});

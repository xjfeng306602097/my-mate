import assert from "node:assert/strict";
import test from "node:test";
import { buildPublishedTemplate, seedAgentProfile, seedTemplate, startTestServer, postJson, resetTestRoot } from "./helpers.js";

test("Workflow Builder mock input preflight validates and compiles without starting execution", async () => {
  resetTestRoot();
  seedAgentProfile({ profile_id: "backend", name: "Builder backend" });
  seedTemplate(buildPublishedTemplate({
    template_id: "builder-preflight",
    name: "Builder preflight",
    description: "Validate mock input without executing.",
    input_schema: { type: "object", required: ["goal"], properties: { goal: { type: "string" } } },
    nodes: [{
      ...buildPublishedTemplate().nodes[0],
      allowed_skills: [],
    }],
  }));
  const server = await startTestServer();
  try {
    const valid = await postJson(`${server.baseUrl}/api/templates/builder-preflight/test`, { mock_input: { goal: "Test the graph" } });
    assert.equal(valid.status, 200);
    assert.equal(valid.body.mode, "dry_run");
    assert.equal(valid.body.passed, true);
    assert.equal(valid.body.compilation.execution_started, false);
    assert.equal(valid.body.compilation.node_count, 1);

    const missing = await postJson(`${server.baseUrl}/api/templates/builder-preflight/test`, { mock_input: {} });
    assert.equal(missing.status, 200);
    assert.equal(missing.body.passed, false);
    assert.match(missing.body.validation.warnings.join(" "), /Missing required input: goal/u);
    assert.equal(missing.body.compilation.execution_started, false);
  } finally {
    await server.close();
  }
});

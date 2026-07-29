import assert from "node:assert/strict";
import test from "node:test";

import { getJson, postJson, resetTestRoot, startTestServer } from "./helpers.js";

test("production callers cannot create a legacy Run directly", async () => {
  resetTestRoot();
  const inherited = process.env.MY_MATE_ENABLE_LEGACY_RUN_CREATION;
  process.env.MY_MATE_ENABLE_LEGACY_RUN_CREATION = "0";
  const server = await startTestServer();
  try {
    const observation = await postJson(
      `${server.baseUrl}/api/agents/workflow-migration/compatibility-observation/start`,
      {},
    );
    assert.equal(observation.status, 201);
    assert.equal(observation.body.agent_dag_only_observation_read_count, 0);

    const catalog = await getJson(`${server.baseUrl}/api/agent-catalog`);
    assert.equal(catalog.status, 200);
    assert.equal(Array.isArray(catalog.body.items), true);

    const agents = await getJson(`${server.baseUrl}/api/agents`);
    assert.equal(agents.status, 200);
    assert.equal(
      agents.body.workflow_migration.fallback_read_telemetry.agent_dag_only_observation_started_at,
      observation.body.agent_dag_only_observation_started_at,
    );

    const response = await postJson(`${server.baseUrl}/api/runs`, {
      intent: "This must use AgentDag.",
      template_id: "legacy-template",
      inputs: { goal: "Verify P6 write-path retirement." },
    });
    assert.equal(response.status, 410);
    assert.equal(response.body.code, "direct_legacy_run_creation_retired");
    assert.equal(response.body.required_path, "MissionSpec -> OrchestrationDecision -> DagProposal -> AgentDag");
  } finally {
    await server.close();
    if (inherited === undefined) delete process.env.MY_MATE_ENABLE_LEGACY_RUN_CREATION;
    else process.env.MY_MATE_ENABLE_LEGACY_RUN_CREATION = inherited;
  }
});

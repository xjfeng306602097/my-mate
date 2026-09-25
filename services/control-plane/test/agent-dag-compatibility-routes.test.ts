import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import test from "node:test";

import express from "express";

import { registerAgentDagCompatibilityRoutes } from "../src/routes/agent-dag-compatibility-routes.js";

test("retired direct AgentDag mutations retain their 410 compatibility responses", async () => {
  const app = express();
  app.use(express.json());
  registerAgentDagCompatibilityRoutes(app);
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    const creation = await fetch(`${baseUrl}/api/agent-dags`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ session_id: "session-1" }),
    });
    const creationBody = await creation.json();
    assert.equal(creation.status, 410);
    assert.equal(creationBody.code, "direct_agent_dag_creation_retired");
    assert.equal(creationBody.proposal_endpoint, "/api/sessions/session-1/dag-proposals");

    const mutation = await fetch(`${baseUrl}/api/agent-dags/dag-1/tasks`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    const mutationBody = await mutation.json();
    assert.equal(mutation.status, 410);
    assert.equal(mutationBody.code, "direct_agent_dag_mutation_retired");
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
});

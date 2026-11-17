// docs/146 U-26: E2E fixtures mark the Agents they create so Studio can hide
// and archive them. POST /api/agents keeps the definition metadata, and
// disabling an Agent keeps it (and its record) instead of deleting anything.
import assert from "node:assert/strict";
import test from "node:test";
import { getAgentDefinition } from "../src/agent-runtime-store.js";
import { postJson, resetTestRoot, startTestServer } from "./helpers.js";

test("POST /api/agents stores definition metadata and disable keeps the record", async () => {
  resetTestRoot();
  const server = await startTestServer();
  try {
    const created = await postJson(`${server.baseUrl}/api/agents`, {
      agent_id: "fixture-agent",
      name: "Fixture Agent",
      description: "Created by an E2E run",
      metadata: { test_fixture: "desktop-conversation-resilience-e2e" },
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(getAgentDefinition("fixture-agent", "default")?.metadata?.test_fixture, "desktop-conversation-resilience-e2e");

    const ignored = await postJson(`${server.baseUrl}/api/agents`, { agent_id: "plain-agent", name: "Plain Agent", metadata: ["not", "an", "object"] });
    assert.equal(ignored.status, 201);
    assert.equal(getAgentDefinition("plain-agent", "default")?.metadata?.test_fixture, undefined);

    const disabled = await postJson(`${server.baseUrl}/api/agents/fixture-agent/disable`, {});
    assert.equal(disabled.status, 200);
    const stored = getAgentDefinition("fixture-agent", "default");
    assert.equal(stored?.status, "disabled");
    assert.equal(stored?.metadata?.test_fixture, "desktop-conversation-resilience-e2e");
  } finally {
    await server.close();
  }
});

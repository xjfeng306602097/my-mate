import assert from "node:assert/strict";
import test from "node:test";
import { appendAgentDagEvent, subscribeAgentDagEvents } from "../src/agent-dag-event-store.js";
import { resetTestRoot } from "./helpers.js";

test("AgentDag event subscribers receive only newly durable events", () => {
  resetTestRoot();
  const received: number[] = [];
  const unsubscribe = subscribeAgentDagEvents("dag-live-event-test", (event) => received.push(event.sequence));
  const input = {
    workspaceId: "default",
    dagId: "dag-live-event-test",
    nodeId: "node-live-event-test",
    stateRevision: 1,
    type: "node.started" as const,
    payload: { status: "running" },
    idempotencyKey: "dag-live-event",
  };
  try {
    appendAgentDagEvent(input);
    appendAgentDagEvent(input);
    assert.deepEqual(received, [1]);
  } finally {
    unsubscribe();
  }
});

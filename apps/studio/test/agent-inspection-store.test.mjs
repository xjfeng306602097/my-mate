import assert from "node:assert/strict";
import test from "node:test";

import {
  closeAgentInspection,
  completeAgentInspection,
  emptyAgentInspectionState,
  failAgentInspection,
  selectAgent,
  selectAgentTab,
  setAgentInspectionStream,
} from "../src/agent-inspection-store.js";

test("Agent inspection selection owns DAG, node, tab, and request identity", () => {
  const selected = selectAgent(emptyAgentInspectionState(), {
    sessionId: "session-a",
    dagId: "dag-a",
    nodeId: "node-a",
  });
  assert.equal(selected.status, "loading");
  assert.equal(selected.tab, "conversation");

  const outputs = selectAgentTab(selected, "outputs");
  assert.equal(outputs.tab, "outputs");
  assert.equal(selectAgentTab(outputs, "unknown").tab, "conversation");

  const reopened = selectAgent(outputs, {
    sessionId: "session-a",
    dagId: "dag-a",
    nodeId: "node-a",
  });
  assert.equal(reopened.tab, "outputs");
  assert.ok(reopened.requestId > selected.requestId);
});

test("Agent inspection transitions ignore stale request and stream updates", () => {
  const selected = selectAgent(emptyAgentInspectionState(), {
    sessionId: "session-a",
    dagId: "dag-a",
    nodeId: "node-a",
  });
  const other = selectAgent(selected, {
    sessionId: "session-a",
    dagId: "dag-b",
    nodeId: "node-b",
  });

  assert.equal(completeAgentInspection(other, selected), other);
  assert.equal(failAgentInspection(other, selected, "stale"), other);
  assert.equal(setAgentInspectionStream(other, selected, { status: "open", runId: "run-a" }), other);

  const failed = failAgentInspection(other, other, "offline");
  assert.equal(failed.status, "error");
  assert.equal(failed.error, "offline");
  const ready = completeAgentInspection(failed, other);
  assert.equal(ready.status, "ready");
  const live = setAgentInspectionStream(ready, other, { status: "open", runId: "run-b" });
  assert.equal(live.streamStatus, "open");
  assert.equal(live.streamRunId, "run-b");

  const closed = closeAgentInspection(live);
  assert.equal(closed.nodeId, "");
  assert.equal(closed.streamStatus, "idle");
  assert.ok(closed.requestId > live.requestId);
});

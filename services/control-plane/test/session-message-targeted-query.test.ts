import assert from "node:assert/strict";
import test from "node:test";

import {
  createSessionMessage,
  findLatestSessionMessage,
  findLatestSessionMessagesByKey,
} from "../src/session-message-store.js";
import { createSession } from "../src/session-store.js";
import { resetTestRoot } from "./helpers.js";

test("targeted Session message lookup pages backward and returns the latest matching DAG summary", () => {
  resetTestRoot();
  const session = createSession({ title: "Targeted summary lookup" });
  let latestSummaryId = "";

  for (let index = 0; index < 145; index += 1) {
    const isSummary = index === 12 || index === 44;
    const message = createSessionMessage({
      session_id: session.session_id,
      role: "orchestrator",
      kind: "text",
      content: isSummary
        ? { orchestration_summary: true, agent_dag_id: "dag-history", text: `Summary ${index}` }
        : { text: `Message ${index}` },
    });
    if (isSummary) latestSummaryId = message.message_id;
  }

  const found = findLatestSessionMessage(
    session.session_id,
    (message) => message.content.orchestration_summary === true && message.content.agent_dag_id === "dag-history",
    20,
  );

  assert.equal(found?.message_id, latestSummaryId);
  assert.equal(found?.content.text, "Summary 44");
});

test("batched Session summary lookup returns each newest requested DAG summary", () => {
  resetTestRoot();
  const session = createSession({ title: "Batched summary lookup" });
  const expected = new Map<string, string>();

  for (let index = 0; index < 145; index += 1) {
    const dagId = index === 12 || index === 101 ? "dag-first" : index === 44 || index === 133 ? "dag-second" : null;
    const message = createSessionMessage({
      session_id: session.session_id,
      role: "orchestrator",
      kind: "text",
      content: dagId
        ? { orchestration_summary: true, agent_dag_id: dagId, text: `Summary ${index}` }
        : { text: `Message ${index}` },
    });
    if (dagId) expected.set(dagId, message.message_id);
  }

  const found = findLatestSessionMessagesByKey(
    session.session_id,
    ["dag-first", "dag-second", "dag-missing"],
    (message) => message.content.orchestration_summary === true && typeof message.content.agent_dag_id === "string"
      ? message.content.agent_dag_id
      : null,
    20,
  );

  assert.equal(found.get("dag-first")?.message_id, expected.get("dag-first"));
  assert.equal(found.get("dag-second")?.message_id, expected.get("dag-second"));
  assert.equal(found.has("dag-missing"), false);
});

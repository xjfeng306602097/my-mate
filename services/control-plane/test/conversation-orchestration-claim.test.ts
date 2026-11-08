import assert from "node:assert/strict";
import test from "node:test";
import { claimedOrchestrationRecordIds, guardConversationOrchestrationClaims } from "../src/conversation-orchestration-claim.js";
import { createSession } from "../src/session-store.js";
import { resetTestRoot } from "./helpers.js";

test("orchestration tool names are not treated as durable record ids", () => {
  assert.deepEqual(
    claimedOrchestrationRecordIds("Create a DAG Proposal, then call dag_run and dag_status after confirmation."),
    [],
  );
});

test("durable orchestration ids are still extracted for verification", () => {
  assert.deepEqual(
    claimedOrchestrationRecordIds(
      "Started agent_dag_123e4567-e89b-12d3-a456-426614174000 with agent_run_abcd_123 and run_20260802T010203Z_001.",
    ),
    [
      "agent_dag_123e4567-e89b-12d3-a456-426614174000",
      "agent_run_abcd_123",
      "run_20260802T010203Z_001",
    ],
  );
});

test("artifact success and local negation do not imply orchestration creation", () => {
  resetTestRoot();
  const session = createSession({ title: "Direct artifact delivery" });
  for (const text of [
    "文件已生成，未创建 DAG、未委派子 Agent、未联网。",
    "文件已生成但未创建 DAG。", "文件已生成且未创建 DAG。", "Created a file and have not created a DAG.", "Created a file. No DAG was created.",
    "I have not created a DAG.", "The workflow has not been created.",
  ]) assert.equal(guardConversationOrchestrationClaims(session.session_id, text).rejected, false, text);
  for (const text of ["未创建文件，但已创建 DAG。", "I have not created a file, but created a DAG.",
    "The workflow is now running.", "已创建 DAG 并开始执行。", "Started Agent DAG agent_dag_missing."])
    assert.equal(guardConversationOrchestrationClaims(session.session_id, text).rejected, true, text);
});

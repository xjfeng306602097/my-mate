import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { appendAgentDagEvent } from "../src/agent-dag-event-store.js";
import { appendAgentRunEvent } from "../src/agent-run-event-store.js";
import {
  AGENT_DAG_EVENTS_DIR,
  AGENT_RUN_EVENTS_DIR,
  RUNTIME_WORKSPACE_CHANGE_SETS_DIR,
  RUNTIME_WORKSPACE_FILE_PROJECTIONS_DIR,
  SESSION_MESSAGES_DIR,
} from "../src/config.js";
import {
  checkStorageDerivedIndexes,
  rebuildStorageDerivedIndexes,
} from "../src/storage-derived-index-maintenance.js";
import { sessionRecallPathsForTests } from "../src/session-recall-store.js";
import { createSession } from "../src/session-store.js";
import { getJsonStorageBackend } from "../src/storage-backend.js";
import type { RuntimeWorkspaceChangeSet } from "../src/runtime/workspace-change-set.js";
import { resetTestRoot } from "./helpers.js";

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function changeSet(id: string, sessionId: string): RuntimeWorkspaceChangeSet {
  return {
    schema_version: 1,
    change_set_id: id,
    run_id: "run-maintenance",
    node_run_id: "node-maintenance",
    job_id: "job-maintenance",
    origin: "runtime",
    session_id: sessionId,
    workspace_binding_id: null,
    source_root: "C:/workspace",
    sandbox_root: "C:/sandbox",
    status: "pending",
    changes: [{
      relative_path: "report.txt",
      kind: "added",
      before_sha256: null,
      after_sha256: "after",
      before_size_bytes: null,
      after_size_bytes: 12,
      mode: null,
      diff: { status: "available", truncated: false, lines: [{ kind: "added", text: "report", old_line: null, new_line: 1 }] },
    }],
    blocked_reason: null,
    created_at: "2026-08-16T00:00:00.000Z",
    resolved_at: null,
    resolved_by: null,
    resolution_comment: null,
  };
}

test("derived index maintenance detects and rebuilds Session, DAG, AgentRun, and Change Set projections", () => {
  resetTestRoot();
  const storage = getJsonStorageBackend();
  const sessionId = createSession({ title: "Derived index fixture" }).session_id;
  storage.writeJson(path.join(SESSION_MESSAGES_DIR, sessionId, "message-1.json"), {
    message_id: "message-1",
    session_id: sessionId,
    role: "user",
    kind: "message",
    content: { text: "remember this canonical message" },
    created_at: "2026-08-16T00:00:00.000Z",
    linked_run_id: null,
    linked_node_run_id: null,
  });

  const dagId = "dag-derived-index";
  appendAgentDagEvent({ workspaceId: "default", dagId, nodeId: "node-a", stateRevision: 1, type: "route.evaluated", payload: {}, idempotencyKey: "dag-key" });
  const agentRunId = "agent-run-derived-index";
  appendAgentRunEvent({ workspaceId: "default", dagId, nodeId: "node-a", taskId: "task-a", agentRunId, type: "agent.started", status: "running", summary: "started", idempotencyKey: "run-key" });
  storage.writeJson(path.join(RUNTIME_WORKSPACE_CHANGE_SETS_DIR, "change-derived-index.json"), changeSet("change-derived-index", sessionId));
  storage.writeJson(path.join(RUNTIME_WORKSPACE_FILE_PROJECTIONS_DIR, `${sessionId}.json`), { invalid: true });

  const dagRoot = path.join(AGENT_DAG_EVENTS_DIR, encodeURIComponent(dagId));
  const runRoot = path.join(AGENT_RUN_EVENTS_DIR, encodeURIComponent(agentRunId));
  storage.removeJson(path.join(dagRoot, "_cursor.json"));
  storage.removeJson(path.join(dagRoot, "_latest", `${sha256("node-a")}.json`));
  storage.removeJson(path.join(runRoot, "_cursor.json"));
  storage.writeJson(path.join(runRoot, "_idempotency", `${sha256("stale-key")}.json`), { stale: true });
  const { journal } = sessionRecallPathsForTests();
  fs.mkdirSync(path.dirname(journal), { recursive: true });
  fs.writeFileSync(journal, "{not valid json}\n", "utf8");

  const before = checkStorageDerivedIndexes();
  assert.equal(before.ok, false);
  assert.ok(before.issues.some((issue) => issue.index_kind === "session_recall_journal" && issue.issue === "malformed"));
  assert.ok(before.issues.some((issue) => issue.index_kind === "agent_dag_event" && issue.issue === "missing"));
  assert.ok(before.issues.some((issue) => issue.index_kind === "agent_run_event" && issue.issue === "stale"));
  assert.ok(before.issues.some((issue) => issue.index_kind === "workspace_change_set_projection" && issue.issue === "stale"));

  const rebuilt = rebuildStorageDerivedIndexes();
  assert.equal(rebuilt.report_after.ok, true);
  assert.equal(rebuilt.rebuilt.find((item) => item.index_kind === "session_recall_journal")?.records, 1);
  assert.equal(rebuilt.rebuilt.find((item) => item.index_kind === "workspace_change_set_session")?.records, 1);
  assert.ok(fs.readFileSync(journal, "utf8").includes("remember this canonical message"));
});

test("Change Set Session cache inconsistencies are surfaced without mutating canonical records", () => {
  resetTestRoot();
  const storage = getJsonStorageBackend();
  const sessionId = "session-change-set-cache";
  storage.writeJson(path.join(RUNTIME_WORKSPACE_CHANGE_SETS_DIR, "change-first.json"), changeSet("change-first", sessionId));
  // The first audit warms the store's current private Session index.
  checkStorageDerivedIndexes();
  storage.writeJson(path.join(RUNTIME_WORKSPACE_CHANGE_SETS_DIR, "change-second.json"), changeSet("change-second", sessionId));

  const report = checkStorageDerivedIndexes();
  assert.ok(report.issues.some((issue) => issue.index_kind === "workspace_change_set_session" && issue.issue === "stale"));
  assert.equal(storage.readJson<RuntimeWorkspaceChangeSet>(path.join(RUNTIME_WORKSPACE_CHANGE_SETS_DIR, "change-second.json")).change_set_id, "change-second");

  const rebuilt = rebuildStorageDerivedIndexes();
  assert.equal(rebuilt.report_after.ok, true);
  assert.equal(rebuilt.rebuilt.find((item) => item.index_kind === "workspace_change_set_session")?.records, 2);
});
